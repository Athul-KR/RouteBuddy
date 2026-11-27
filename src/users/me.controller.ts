import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Patch,
  Post,
  Put,
  Req,
  StreamableFile,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import bcrypt from 'bcryptjs';
import { IsNumber, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import type { Request } from 'express';
import { DataSource, Repository } from 'typeorm';
import { issueTokens, UserId } from '../common/auth.js';
import { defined } from '../common/util.js';
import { INTEREST_TOPICS } from '../providers/providers.js';
import { AppNotification, Avatar, DEFAULT_SETTINGS, Reminder, SavedRoute, User, UserSettings, WaterLog } from '../common/entities.js';

class UpdateMeDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(60) name?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsNumber() lat?: number;
  @IsOptional() @IsNumber() lon?: number;
}

class ChangePasswordDto {
  @IsString() current: string;
  @IsString() @MinLength(8, { message: 'Use at least 8 characters for the new password.' })
  @Matches(/\d/, { message: 'Add a number to the new password.' })
  password: string;
}

/** Largest photo accepted. The app sends a resized JPEG of about 100 KB. */
const MAX_AVATAR = 2 * 1024 * 1024;

/** The picture type from the file's first bytes, so a mislabelled upload is refused. */
function imageType(b: Buffer): string | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function publicUser(u: User) {
  const { passwordHash: _, tokenVersion: __, ...rest } = u;
  return { ...rest, settings: { ...DEFAULT_SETTINGS, ...u.settings } };
}

@Controller('v1/me')
export class MeController {
  constructor(
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Avatar) private avatars: Repository<Avatar>,
    private db: DataSource,
    private jwt: JwtService,
  ) {}

  private async get(id: number) {
    const u = await this.users.findOneBy({ id });
    if (!u) throw new NotFoundException();
    return u;
  }

  @Get()
  async me(@UserId() id: number) {
    return publicUser(await this.get(id));
  }

  @Patch()
  async update(@UserId() id: number, @Body() dto: UpdateMeDto) {
    const u = await this.get(id);
    const changes = defined(dto);
    if (typeof changes.name === 'string') {
      changes.name = changes.name.trim();
      if (!changes.name) throw new BadRequestException('Add your name.');
    }
    Object.assign(u, changes);
    return publicUser(await this.users.save(u));
  }

  /** Changes the password after checking the current one. Every other device is signed out; this one gets new tokens. */
  @Post('password')
  @HttpCode(200)
  async password(@UserId() id: number, @Body() dto: ChangePasswordDto) {
    const u = await this.get(id);
    if (!(await bcrypt.compare(dto.current, u.passwordHash))) throw new UnauthorizedException('Your current password is not right.');
    if (dto.current === dto.password) throw new BadRequestException('Pick a password different from the current one.');
    u.passwordHash = await bcrypt.hash(dto.password, 10);
    u.tokenVersion = (u.tokenVersion ?? 0) + 1;
    return issueTokens(this.jwt, await this.users.save(u));
  }

  /** The profile photo. */
  @Get('avatar')
  async avatar(@UserId() id: number) {
    const a = await this.avatars.findOneBy({ userId: id });
    if (!a) throw new NotFoundException('No profile photo');
    return new StreamableFile(Buffer.from(a.data, 'base64'), { type: a.mime });
  }

  /** Sets the profile photo from the raw image in the body (JPEG, PNG or WebP, up to 2 MB). */
  @Put('avatar')
  async setAvatar(@UserId() id: number, @Req() req: Request) {
    const body = req.body as unknown;
    if (!Buffer.isBuffer(body) || body.length === 0) throw new BadRequestException('Send the photo as an image.');
    if (body.length > MAX_AVATAR) throw new BadRequestException('That photo is too large.');
    const mime = imageType(body);
    if (!mime) throw new BadRequestException('Use a JPEG, PNG or WebP photo.');
    const u = await this.get(id);
    await this.avatars.save({ userId: id, mime, data: body.toString('base64') });
    u.avatarAt = String(Date.now());
    return publicUser(await this.users.save(u));
  }

  @Delete('avatar')
  async removeAvatar(@UserId() id: number) {
    const u = await this.get(id);
    await this.avatars.delete({ userId: id });
    u.avatarAt = null;
    return publicUser(await this.users.save(u));
  }

  /** Accepts a partial settings object and merges it. */
  @Put('settings')
  async settings(@UserId() id: number, @Body() body: Partial<UserSettings>) {
    const u = await this.get(id);
    const allowed = Object.keys(DEFAULT_SETTINGS);
    const clean = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)));
    // Interests: known topic names only.
    if ('newsTopics' in clean) {
      const list = Array.isArray(clean.newsTopics) ? clean.newsTopics : [];
      clean.newsTopics = [...new Set(list.filter((t): t is string => typeof t === 'string' && INTEREST_TOPICS.includes(t)))];
    }
    u.settings = { ...DEFAULT_SETTINGS, ...u.settings, ...clean };
    return publicUser(await this.users.save(u));
  }

  @Get('export')
  async export(@UserId() id: number) {
    return {
      user: publicUser(await this.get(id)),
      routes: await this.db.getRepository(SavedRoute).findBy({ userId: id }),
      reminders: await this.db.getRepository(Reminder).findBy({ userId: id }),
      waterLogs: await this.db.getRepository(WaterLog).findBy({ userId: id }),
      notifications: await this.db.getRepository(AppNotification).findBy({ userId: id }),
    };
  }

  /** Removes every row that belongs to the user. */
  @Delete()
  @HttpCode(204)
  async remove(@UserId() id: number) {
    await this.db.transaction(async (m) => {
      for (const E of [SavedRoute, Reminder, WaterLog, AppNotification, Avatar]) await m.delete(E, { userId: id });
      await m.delete(User, { id });
    });
  }
}
