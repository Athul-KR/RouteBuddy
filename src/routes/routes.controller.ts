import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseIntPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Repository } from 'typeorm';
import { UserId } from '../common/auth.js';
import { SavedRoute, type Vehicle } from '../common/entities.js';
import { defined, distanceToLine } from '../common/util.js';
import { ALONG_KINDS, AlongRouteProvider, type AlongKind, RoutingProvider } from '../providers/providers.js';
import { type Guide, guideFromBends, GuideService, nearestIndex, pathLength, prepend, withStop } from './guide.js';
import { RouteStatusService } from './route-status.service.js';

const VEH = ['car', 'bike2', 'cycle', 'walk'];

class CreateRouteDto {
  @IsOptional() @IsString() name?: string;
  @IsString() fromName: string;
  @IsNumber() fromLat: number;
  @IsNumber() fromLon: number;
  @IsString() toName: string;
  @IsNumber() toLat: number;
  @IsNumber() toLon: number;
  @IsOptional() @IsIn(VEH) vehicle?: Vehicle;
  /** Weekdays, 0 = Sunday to 6 = Saturday. */
  @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) days: number[];
  @Matches(/^\d{2}:\d{2}$/) departTime: string;
  @IsOptional() @IsInt() @Min(1) @Max(120) thresholdMin?: number;
  /** The option the user picked in the preview. Without it, the server plans the route itself. */
  @IsOptional() @IsArray() @ArrayMinSize(2) @ArrayMaxSize(20000) geometry?: [number, number][];
  @IsOptional() @IsNumber() @Min(0) @Max(1440) usualMin?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(5000) distanceKm?: number;
}

/** A picked path must be [lon, lat] pairs that start and end near the chosen places (within ~1 km). */
function validPath(d: CreateRouteDto): [number, number][] | null {
  const g = d.geometry;
  if (!g) return null;
  const ok = g.every((p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n)) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90);
  const near = (p: [number, number], lon: number, lat: number) => Math.abs(p[0] - lon) < 0.01 && Math.abs(p[1] - lat) < 0.01;
  if (!ok || !near(g[0], d.fromLon, d.fromLat) || !near(g[g.length - 1], d.toLon, d.toLat)) {
    throw new BadRequestException('The chosen route does not match the start and destination');
  }
  return g;
}

class UpdateRouteDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsIn(VEH) vehicle?: Vehicle;
  @IsOptional() @IsInt() @Min(1) @Max(120) thresholdMin?: number;
}

class ScheduleDto {
  /** Weekdays, 0 = Sunday to 6 = Saturday. */
  @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) days: number[];
  @Matches(/^\d{2}:\d{2}$/) departTime: string;
}

class SimulateDto {
  @IsBoolean() on: boolean;
}

class PreviewDto {
  @IsNumber() fromLat: number;
  @IsNumber() fromLon: number;
  @IsNumber() toLat: number;
  @IsNumber() toLon: number;
  @IsOptional() @IsIn(VEH) vehicle?: Vehicle;
}

class GuideDto {
  /** Where the phone is now. Off the route, the guidance starts from here. */
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lon?: number;
  /** The last place the phone was on the route, so a reroute rejoins it ahead rather than behind. */
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lastLat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lastLon?: number;
  /** A stop on the way (a petrol pump, food, an ATM...): go there first, then back onto the route. */
  @IsOptional() @IsNumber() @Min(-90) @Max(90) viaLat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) viaLon?: number;
}

@Controller('v1/routes')
export class RoutesController {
  constructor(
    @InjectRepository(SavedRoute) private routes: Repository<SavedRoute>,
    private routing: RoutingProvider,
    private statusSvc: RouteStatusService,
    private along: AlongRouteProvider,
    private guides: GuideService,
  ) {}

  private async own(userId: number, id: number) {
    const r = await this.routes.findOneBy({ id, userId });
    if (!r) throw new NotFoundException('Route not found');
    return r;
  }

  @Get()
  async list(@UserId() userId: number) {
    const list = await this.routes.find({ where: { userId }, order: { departTime: 'ASC' } });
    return Promise.all(list.map(async (r) => ({ ...r, status: await this.statusSvc.status(r) })));
  }

  /** Up to three route options for a draft route, fastest first, before saving. */
  @Post('preview')
  @HttpCode(200)
  async preview(@Body() d: PreviewDto) {
    return { options: await this.routing.options([d.fromLon, d.fromLat], [d.toLon, d.toLat], d.vehicle ?? 'car') };
  }

  @Post()
  async create(@UserId() userId: number, @Body() d: CreateRouteDto) {
    const vehicle = d.vehicle ?? 'car';
    const picked = validPath(d);
    const path = picked && d.usualMin !== undefined && d.distanceKm !== undefined
      ? { geometry: picked, minutes: Math.round(d.usualMin), distanceKm: d.distanceKm }
      : await this.routing.route([d.fromLon, d.fromLat], [d.toLon, d.toLat], vehicle);
    const r = await this.routes.save(
      this.routes.create({
        ...defined(d), userId, vehicle, name: d.name || `${d.fromName} → ${d.toName}`, thresholdMin: d.thresholdMin ?? 10,
        geometry: path.geometry, usualMin: path.minutes, distanceKm: path.distanceKm,
      }),
    );
    return { ...r, status: await this.statusSvc.status(r) };
  }

  @Get(':id')
  async one(@UserId() userId: number, @Param('id', ParseIntPipe) id: number) {
    const r = await this.own(userId, id);
    return { ...r, status: await this.statusSvc.status(r) };
  }

  @Patch(':id')
  async update(@UserId() userId: number, @Param('id', ParseIntPipe) id: number, @Body() d: UpdateRouteDto) {
    const r = await this.own(userId, id);
    if (d.vehicle && d.vehicle !== r.vehicle) {
      const path = await this.routing.route([r.fromLon, r.fromLat], [r.toLon, r.toLat], d.vehicle);
      Object.assign(r, { geometry: path.geometry, usualMin: path.minutes, distanceKm: path.distanceKm });
    }
    Object.assign(r, defined(d));
    const saved = await this.routes.save(r);
    return { ...saved, status: await this.statusSvc.status(saved, true) };
  }

  @Put(':id/schedule')
  async schedule(@UserId() userId: number, @Param('id', ParseIntPipe) id: number, @Body() d: ScheduleDto) {
    const r = await this.own(userId, id);
    Object.assign(r, defined(d));
    return this.routes.save(r);
  }

  /** Test switch: fakes a closure on this route. 404 unless ALLOW_SIMULATION=true. */
  @Post(':id/simulate-closure')
  @HttpCode(200)
  async simulate(@UserId() userId: number, @Param('id', ParseIntPipe) id: number, @Body() d: SimulateDto) {
    if (!RouteStatusService.simulationAllowed) throw new NotFoundException();
    const r = await this.own(userId, id);
    this.statusSvc.simulateClosure(r.id, d.on);
    return this.statusSvc.status(r, true);
  }

  /** Petrol pumps, food, hotels, ATMs or EV chargers along the route you would drive now (the bypass, if there is one). */
  @Get(':id/places')
  async places(@UserId() userId: number, @Param('id', ParseIntPipe) id: number, @Query('kind') kind?: string) {
    if (!kind || !(kind in ALONG_KINDS)) throw new BadRequestException(`kind must be one of: ${Object.keys(ALONG_KINDS).join(', ')}`);
    const r = await this.own(userId, id);
    const st = await this.statusSvc.status(r);
    const geometry = st.bypass?.geometry ?? r.geometry;
    const places = await this.along.search(`${r.id}:${st.bypass ? 'bypass' : 'route'}:${r.vehicle}`, geometry, kind as AlongKind);
    return { kind, onBypass: !!st.bypass, places };
  }

  /**
   * Turn-by-turn guidance for the route (its bypass, if there is one). Given where the phone is and it is off the
   * route, the guidance first leads back onto the route, ahead of where the phone last was on it.
   */
  @Post(':id/guide')
  @HttpCode(200)
  async guide(@UserId() userId: number, @Param('id', ParseIntPipe) id: number, @Body() d: GuideDto) {
    const r = await this.own(userId, id);
    const st = await this.statusSvc.status(r);
    const path = st.bypass?.geometry ?? r.geometry;
    const total = Math.max(1, pathLength(path));
    let minutes = st.bypass?.minutes ?? st.nowMin;
    const here: [number, number] | null = d.lat != null && d.lon != null ? [d.lon, d.lat] : null;
    let g: Guide;
    let rerouted = false;
    if (d.viaLat != null && d.viaLon != null && path.length >= 2) {
      g = await this.viaStop(r, path, here, [d.viaLon, d.viaLat], d.lastLat != null && d.lastLon != null ? [d.lastLon, d.lastLat] : null);
      minutes = Math.max(1, Math.round((minutes * g.distanceM) / total));
    } else if (here && path.length >= 2 && distanceToLine(here, path) > 120) {
      rerouted = true;
      const hint = d.lastLat != null && d.lastLon != null ? nearestIndex(path, [d.lastLon, d.lastLat]) : 0;
      const j = nearestIndex(path, here, hint);
      const rest = path.slice(j);
      if (rest.length >= 2 && pathLength(rest) > 300) {
        const [lead, along] = await Promise.all([this.guides.between(here, path[j], r.vehicle), this.guides.along(rest, r.vehicle)]);
        g = lead ? prepend(lead, along) : along;
      } else {
        g = (await this.guides.between(here, [r.toLon, r.toLat], r.vehicle)) ?? (await this.guides.along(path, r.vehicle));
      }
      minutes = Math.max(1, Math.round((minutes * g.distanceM) / total));
    } else {
      g = await this.guides.along(path, r.vehicle);
    }
    return { ...g, minutes, rerouted, onBypass: !!st.bypass, vehicle: r.vehicle, toName: r.toName };
  }

  /**
   * From where the phone is (or the start) to the stop, then back onto the route ahead of the stop and on to
   * the destination. Without the router, the legs to and from the stop are straight lines.
   */
  private async viaStop(r: SavedRoute, path: [number, number][], here: [number, number] | null, via: [number, number], last: [number, number] | null): Promise<Guide> {
    const line = async (a: [number, number], b: [number, number]) => (await this.guides.between(a, b, r.vehicle)) ?? guideFromBends([a, b]);
    const start = here ?? path[0];
    const fromIdx = nearestIndex(path, last ?? start);
    // Rejoin where the stop is closest to the route, never behind where you already are.
    const j = nearestIndex(path, via, fromIdx);
    const rest = path.slice(j);
    const [toStop, back, along] = await Promise.all([
      line(start, via),
      rest.length >= 2 && pathLength(rest) > 300 ? line(via, path[j]) : line(via, [r.toLon, r.toLat]),
      rest.length >= 2 && pathLength(rest) > 300 ? this.guides.along(rest, r.vehicle) : Promise.resolve(null),
    ]);
    return withStop(toStop, along ? prepend(back, along) : back);
  }

  @Get(':id/status')
  async status(@UserId() userId: number, @Param('id', ParseIntPipe) id: number) {
    return this.statusSvc.status(await this.own(userId, id), true);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@UserId() userId: number, @Param('id', ParseIntPipe) id: number) {
    await this.routes.remove(await this.own(userId, id));
  }
}
