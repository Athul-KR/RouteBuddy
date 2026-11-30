import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';

// Use a throwaway database for tests.
process.env.DB_FILE = `data/test-${Date.now()}.sqlite`;
const { AppModule } = await import('./../src/app.module.js');

describe('Everyday Buddy API (e2e)', () => {
  let app: INestApplication<App>;
  let token = '';
  const auth = () => ({ authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    (app as unknown as { useBodyParser: (t: string, o: object) => void }).useBodyParser('raw', { type: ['audio/*', 'image/*', 'application/octet-stream'], limit: '4mb' });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('health is public', async () => {
    const res = await request(app.getHttpServer()).get('/v1/health').expect(200);
    expect(res.body.ok).toBe(true);
  });

  it('rejects requests without a token', () => request(app.getHttpServer()).get('/v1/dashboard').expect(401));

  it('validates sign-up input', () => request(app.getHttpServer()).post('/v1/auth/register').send({ email: 'bad', password: '1' }).expect(400));

  it('registers, logs in and refreshes', async () => {
    const reg = await request(app.getHttpServer())
      .post('/v1/auth/register').send({ name: 'Test', email: 'test@example.com', password: 'secret123' }).expect(201);
    expect(reg.body.accessToken).toBeTruthy();
    await request(app.getHttpServer()).post('/v1/auth/register').send({ name: 'Test', email: 'test@example.com', password: 'secret123' }).expect(409);
    await request(app.getHttpServer()).post('/v1/auth/login').send({ email: 'test@example.com', password: 'wrong-pass' }).expect(401);
    const login = await request(app.getHttpServer()).post('/v1/auth/login').send({ email: 'TEST@example.com', password: 'secret123' }).expect(200);
    token = login.body.accessToken;
    const ref = await request(app.getHttpServer()).post('/v1/auth/refresh').send({ refreshToken: login.body.refreshToken }).expect(200);
    expect(ref.body.accessToken).toBeTruthy();
    // An access token must not work as a refresh token.
    await request(app.getHttpServer()).post('/v1/auth/refresh').send({ refreshToken: token }).expect(401);
  });

  it('merges settings and ignores unknown keys', async () => {
    const res = await request(app.getHttpServer()).put('/v1/me/settings').set(auth()).send({ dark: true, hacker: 1 }).expect(200);
    expect(res.body.settings.dark).toBe(true);
    expect(res.body.settings.hacker).toBeUndefined();
    expect(res.body.passwordHash).toBeUndefined();
  });

  it('keeps only known news interests', async () => {
    const res = await request(app.getHttpServer()).put('/v1/me/settings').set(auth()).send({ newsTopics: ['Sports', 'Politics', 'Gossip', 'Sports', 7] }).expect(200);
    expect(res.body.settings.newsTopics).toEqual(['Sports', 'Politics']);
  });

  it('sets, serves and removes a profile photo', async () => {
    // The smallest valid JPEG header is enough: the server checks the first bytes, not the whole picture.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
    await request(app.getHttpServer()).get('/v1/me/avatar').set(auth()).expect(404);
    await request(app.getHttpServer()).put('/v1/me/avatar').set(auth()).set('content-type', 'image/jpeg').send(Buffer.from('not a picture')).expect(400);
    const set = await request(app.getHttpServer()).put('/v1/me/avatar').set(auth()).set('content-type', 'image/jpeg').send(jpeg).expect(200);
    expect(set.body.avatarAt).toBeTruthy();
    const got = await request(app.getHttpServer()).get('/v1/me/avatar').set(auth()).buffer(true).parse((res, cb) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => cb(null, Buffer.concat(parts)));
    }).expect(200);
    expect(got.headers['content-type']).toContain('image/jpeg');
    expect(Buffer.compare(got.body as Buffer, jpeg)).toBe(0);
    const del = await request(app.getHttpServer()).delete('/v1/me/avatar').set(auth()).expect(200);
    expect(del.body.avatarAt).toBeNull();
    await request(app.getHttpServer()).get('/v1/me/avatar').set(auth()).expect(404);
  });

  it('edits the name and refuses a blank one', async () => {
    const me = await request(app.getHttpServer()).patch('/v1/me').set(auth()).send({ name: '  Anu  ' }).expect(200);
    expect(me.body.name).toBe('Anu');
    expect(me.body.tokenVersion).toBeUndefined();
    await request(app.getHttpServer()).patch('/v1/me').set(auth()).send({ name: '   ' }).expect(400);
    await request(app.getHttpServer()).patch('/v1/me').set(auth()).send({ name: 'Test' }).expect(200);
  });

  it('changes the password and signs out other devices', async () => {
    const other = await request(app.getHttpServer()).post('/v1/auth/login').send({ email: 'test@example.com', password: 'secret123' }).expect(200);
    await request(app.getHttpServer()).post('/v1/me/password').set(auth()).send({ current: 'wrong-pass', password: 'newpass123' }).expect(401);
    await request(app.getHttpServer()).post('/v1/me/password').set(auth()).send({ current: 'secret123', password: 'short1' }).expect(400);
    await request(app.getHttpServer()).post('/v1/me/password').set(auth()).send({ current: 'secret123', password: 'nonumbers' }).expect(400);
    const res = await request(app.getHttpServer()).post('/v1/me/password').set(auth()).send({ current: 'secret123', password: 'newpass123' }).expect(200);
    // The old tokens stop working, everywhere.
    await request(app.getHttpServer()).get('/v1/me').set(auth()).expect(401);
    await request(app.getHttpServer()).get('/v1/me').set({ authorization: `Bearer ${other.body.accessToken}` }).expect(401);
    await request(app.getHttpServer()).post('/v1/auth/refresh').send({ refreshToken: other.body.refreshToken }).expect(401);
    // This device carries on with the new ones.
    token = res.body.accessToken;
    await request(app.getHttpServer()).get('/v1/me').set(auth()).expect(200);
    await request(app.getHttpServer()).post('/v1/auth/login').send({ email: 'test@example.com', password: 'secret123' }).expect(401);
    await request(app.getHttpServer()).post('/v1/auth/login').send({ email: 'test@example.com', password: 'newpass123' }).expect(200);
    // Back to the old password for the tests below.
    const back = await request(app.getHttpServer()).post('/v1/me/password').set(auth()).send({ current: 'newpass123', password: 'secret123' }).expect(200);
    token = back.body.accessToken;
  });

  it('creates, completes and deletes a reminder', async () => {
    const r = await request(app.getHttpServer()).post('/v1/reminders').set(auth()).send({ title: 'Call mom', time: '18:00' }).expect(201);
    let list = await request(app.getHttpServer()).get('/v1/reminders').set(auth()).expect(200);
    expect(list.body.today).toHaveLength(1);
    await request(app.getHttpServer()).post(`/v1/reminders/${r.body.id}/log`).set(auth()).expect(201);
    list = await request(app.getHttpServer()).get('/v1/reminders').set(auth()).expect(200);
    expect(list.body.today[0].done).toBe(true);
    await request(app.getHttpServer()).delete(`/v1/reminders/${r.body.id}`).set(auth()).expect(204);
    await request(app.getHttpServer()).post('/v1/reminders').set(auth()).send({ title: 'x', time: '25:99x' }).expect(400);
  });

  it('keeps fields a partial update leaves out', async () => {
    const r = await request(app.getHttpServer()).post('/v1/reminders').set(auth()).send({ title: 'Gym', time: '07:00', repeat: 'daily' }).expect(201);
    const u = await request(app.getHttpServer()).patch(`/v1/reminders/${r.body.id}`).set(auth()).send({ time: '07:30' }).expect(200);
    expect(u.body).toMatchObject({ title: 'Gym', time: '07:30', repeat: 'daily' });
    const me = await request(app.getHttpServer()).patch('/v1/me').set(auth()).send({ city: 'Kozhikode' }).expect(200);
    expect(me.body).toMatchObject({ name: 'Test', city: 'Kozhikode' });
    await request(app.getHttpServer()).delete(`/v1/reminders/${r.body.id}`).set(auth()).expect(204);
  });

  it('saves the route option the user picked, and rejects one that does not match the places', async () => {
    const base = { fromName: 'A', fromLat: 8.5466, fromLon: 76.9426, toName: 'B', toLat: 8.5052, toLon: 76.96, days: [1], departTime: '08:30' };
    const picked = [[76.9426, 8.5466], [76.95, 8.53], [76.96, 8.5052]];
    const r = await request(app.getHttpServer()).post('/v1/routes').set(auth())
      .send({ ...base, geometry: picked, usualMin: 18, distanceKm: 7.4 }).expect(201);
    expect(r.body).toMatchObject({ geometry: picked, usualMin: 18, distanceKm: 7.4 });
    await request(app.getHttpServer()).post('/v1/routes').set(auth())
      .send({ ...base, geometry: [[70, 10], [71, 11]], usualMin: 5, distanceKm: 1 }).expect(400);
    const g = await request(app.getHttpServer()).post(`/v1/routes/${r.body.id}/guide`).set(auth()).send({ lat: 8.5466, lon: 76.9426 }).expect(200);
    expect(g.body.steps[0].type).toBe('depart');
    expect(g.body.steps.at(-1)).toMatchObject({ type: 'arrive', i: g.body.geometry.length - 1 });
    expect(g.body).toMatchObject({ rerouted: false, toName: 'B' });
    const v = await request(app.getHttpServer()).post(`/v1/routes/${r.body.id}/guide`).set(auth()).send({ lat: 8.5466, lon: 76.9426, viaLat: 8.53, viaLon: 76.952 }).expect(200);
    expect(v.body.steps.map((s: { type: string }) => s.type)).toContain('stop');
    expect(v.body.steps.at(-1).type).toBe('arrive');
    await request(app.getHttpServer()).post(`/v1/routes/${r.body.id}/guide`).set(auth()).send({ lat: 'x' }).expect(400);
    await request(app.getHttpServer()).get(`/v1/routes/${r.body.id}/places?kind=casino`).set(auth()).expect(400);
    await request(app.getHttpServer()).get(`/v1/routes/999999/places?kind=petrol`).set(auth()).expect(404);
    await request(app.getHttpServer()).delete(`/v1/routes/${r.body.id}`).set(auth()).expect(204);
  });

  it('chat validates input and says when the assistant is not set up', async () => {
    await request(app.getHttpServer()).post('/v1/chat').set(auth()).send({ messages: [] }).expect(400);
    await request(app.getHttpServer()).post('/v1/chat').set(auth()).send({ messages: [{ role: 'system', content: 'hi' }] }).expect(400);
    await request(app.getHttpServer()).post('/v1/chat').send({ messages: [{ role: 'user', content: 'hi' }] }).expect(401);
    if (!process.env.ANTHROPIC_API_KEY) {
      await request(app.getHttpServer()).post('/v1/chat').set(auth()).send({ messages: [{ role: 'user', content: 'hi' }] }).expect(503);
      await request(app.getHttpServer()).post('/v1/chat/briefing').set(auth()).send({}).expect(503);
    }
    await request(app.getHttpServer()).post('/v1/chat/briefing').send({}).expect(401);
    await request(app.getHttpServer()).post('/v1/chat/briefing').set(auth()).send({ lang: 'fr' }).expect(400);
  });

  it('voice needs a login, says when it is not set up, and rejects empty recordings', async () => {
    await request(app.getHttpServer()).post('/v1/voice/speak').send({ text: 'Hi' }).expect(401);
    const saved = process.env.ELEVENLABS_API_KEY;
    delete process.env.ELEVENLABS_API_KEY;
    await request(app.getHttpServer()).post('/v1/voice/speak').set(auth()).send({ text: 'Hi' }).expect(503);
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    await request(app.getHttpServer()).post('/v1/voice/transcribe').set(auth()).set('content-type', 'audio/mp4').send(Buffer.alloc(10)).expect(400);
    await request(app.getHttpServer()).post('/v1/voice/speak').set(auth()).send({ text: '' }).expect(400);
    // A voice id is only letters and digits, so it can't change the ElevenLabs address.
    await request(app.getHttpServer()).post('/v1/voice/speak').set(auth()).send({ text: 'Hi', voice: '../../x' }).expect(400);
    await request(app.getHttpServer()).get('/v1/voice/voices').expect(401);
    // ElevenLabs stand-in: audio, unless the text asks for a used-up allowance (which ElevenLabs sends as a 401).
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://api.elevenlabs.io/')) return realFetch(input, init);
      if (typeof init?.body === 'string' && init.body.includes('quota please')) {
        return new Response(JSON.stringify({ detail: { status: 'quota_exceeded', message: 'quota' } }), { status: 401 });
      }
      return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    }) as typeof fetch;
    try {
      // Streaming: a login makes a link; the link itself needs none, and an unknown one is refused.
      await request(app.getHttpServer()).post('/v1/voice/prepare').send({ text: 'Hi' }).expect(401);
      await request(app.getHttpServer()).post('/v1/voice/prepare').set(auth()).send({ text: '**' }).expect(400);
      const prep = await request(app.getHttpServer()).post('/v1/voice/prepare').set(auth()).send({ text: 'Hello there' }).expect(200);
      expect(prep.body.url).toMatch(/^\/v1\/voice\/stream\/[A-Za-z0-9_-]{20,}\.mp3$/);
      const audio = await request(app.getHttpServer()).get(prep.body.url).buffer(true).expect(200);
      expect(audio.headers['content-type']).toBe('audio/mpeg');
      // A failure comes back from prepare as a message the app can show, not as a broken audio link.
      const quota = await request(app.getHttpServer()).post('/v1/voice/prepare').set(auth()).send({ text: 'quota please' }).expect(503);
      expect(quota.body.message).toContain("used up this month's speech allowance");
      // Voice samples from Settings are short, and have their own allowance.
      await request(app.getHttpServer()).post('/v1/voice/prepare').set(auth()).send({ text: 'Hi '.repeat(200), sample: true }).expect(400);
      await request(app.getHttpServer()).post('/v1/voice/prepare').set(auth()).send({ text: 'Hi, I am Buddy.', sample: true }).expect(200);
      await request(app.getHttpServer()).get('/v1/voice/stream/not-a-real-link.mp3').expect(404);
    } finally {
      globalThis.fetch = realFetch;
      if (saved === undefined) delete process.env.ELEVENLABS_API_KEY; else process.env.ELEVENLABS_API_KEY = saved;
    }
  });

  it('logs and undoes water', async () => {
    await request(app.getHttpServer()).post('/v1/water-logs').set(auth()).expect(201);
    const two = await request(app.getHttpServer()).post('/v1/water-logs').set(auth()).expect(201);
    expect(two.body.count).toBe(2);
    const undo = await request(app.getHttpServer()).delete('/v1/water-logs/last').set(auth()).expect(200);
    expect(undo.body.count).toBe(1);
    // Amounts in ml: a default glass is 250 ml, a bottle can be logged as 500.
    expect(undo.body.ml).toBe(250);
    const bottle = await request(app.getHttpServer()).post('/v1/water-logs').set(auth()).send({ ml: 500 }).expect(201);
    expect(bottle.body).toMatchObject({ ml: 750, count: 2, goalMl: 2500, last: { ml: 500 } });
    expect(bottle.body.history).toHaveLength(7);
    expect(bottle.body.history[6].ml).toBe(750);
    await request(app.getHttpServer()).post('/v1/water-logs').set(auth()).send({ ml: 5000 }).expect(400);
    await request(app.getHttpServer()).delete('/v1/water-logs/last').set(auth()).expect(200);
  });

  it('keeps a reminder\'s priority, note and notification switch', async () => {
    const r = await request(app.getHttpServer()).post('/v1/reminders').set(auth())
      .send({ title: 'Dentist', time: '10:00', priority: 'high', note: 'Bring the X-ray', notify: false }).expect(201);
    expect(r.body).toMatchObject({ priority: 'high', note: 'Bring the X-ray', notify: false });
    const plain = await request(app.getHttpServer()).post('/v1/reminders').set(auth()).send({ title: 'Call', time: '11:00' }).expect(201);
    expect(plain.body).toMatchObject({ priority: 'medium', notify: true });
    await request(app.getHttpServer()).post('/v1/reminders').set(auth()).send({ title: 'Bad', time: '11:00', priority: 'urgent' }).expect(400);
    const upd = await request(app.getHttpServer()).patch(`/v1/reminders/${r.body.id}`).set(auth()).send({ priority: 'low' }).expect(200);
    expect(upd.body).toMatchObject({ priority: 'low', note: 'Bring the X-ray', title: 'Dentist' });
    await request(app.getHttpServer()).delete(`/v1/reminders/${r.body.id}`).set(auth()).expect(204);
    await request(app.getHttpServer()).delete(`/v1/reminders/${plain.body.id}`).set(auth()).expect(204);
  });

  it('exports and deletes the account', async () => {
    const exp = await request(app.getHttpServer()).get('/v1/me/export').set(auth()).expect(200);
    expect(exp.body.waterLogs).toHaveLength(1);
    await request(app.getHttpServer()).delete('/v1/me').set(auth()).expect(204);
    await request(app.getHttpServer()).post('/v1/auth/login').send({ email: 'test@example.com', password: 'secret123' }).expect(401);
    // The deleted account's token is refused (401, so the app signs in again), not "Not Found".
    await request(app.getHttpServer()).get('/v1/dashboard').set(auth()).expect(401);
  });

  it('refuses a token for an account that no longer matches its id (database reset)', async () => {
    const reg = await request(app.getHttpServer())
      .post('/v1/auth/register').send({ name: 'New', email: 'new@example.com', password: 'secret123' }).expect(201);
    const { JwtService } = await import('@nestjs/jwt');
    const jwt = app.get(JwtService);
    const { sub } = jwt.decode(reg.body.accessToken) as { sub: number };
    // Same id, but issued for an account created at another time; old tokens without the claim too.
    const forged = await jwt.signAsync({ sub, typ: 'access', ca: 1 });
    const legacy = await jwt.signAsync({ sub, typ: 'access' });
    await request(app.getHttpServer()).get('/v1/dashboard').set({ authorization: `Bearer ${forged}` }).expect(401);
    await request(app.getHttpServer()).get('/v1/dashboard').set({ authorization: `Bearer ${legacy}` }).expect(401);
    await request(app.getHttpServer()).get('/v1/dashboard').set({ authorization: `Bearer ${reg.body.accessToken}` }).expect(200);
  });

  it('seeds a demo account with a week of history, once, and recreates what is missing', async () => {
    const { DemoSeed } = await import('./../src/demo/demo-seed.js');
    const { RoutingProvider } = await import('./../src/providers/providers.js');
    const routing = app.get(RoutingProvider);
    const real = routing.route.bind(routing);
    routing.route = async () => ({ geometry: [[76.3086, 10.0261], [76.3636, 10.0107]], minutes: 21, distanceKm: 11.1 }) as Awaited<ReturnType<typeof real>>;
    try {
      const seed = app.get(DemoSeed);
      await seed.seed('Demo.Seed@example.com', 'Test @123');
      await seed.seed('demo.seed@example.com', 'Test @123');
      const login = await request(app.getHttpServer()).post('/v1/auth/login').send({ email: 'demo.seed@example.com', password: 'Test @123' }).expect(200);
      const h = { authorization: `Bearer ${login.body.accessToken}` };
      const water = await request(app.getHttpServer()).get('/v1/water-logs').set(h).expect(200);
      expect(water.body.ml).toBe(1050);
      expect(water.body.history.map((x: { ml: number }) => x.ml)).toEqual([2250, 2650, 1750, 2500, 2900, 2600, 1050]);
      expect(water.body.streak).toBe(3);
      const routes = await request(app.getHttpServer()).get('/v1/routes').set(h).expect(200);
      expect(routes.body.map((r: { name: string }) => r.name).sort()).toEqual(['Back home', 'Morning commute', 'Weekend ride']);
      const notes = await request(app.getHttpServer()).get('/v1/notifications').set(h).expect(200);
      expect(notes.body).toHaveLength(5);
      // Newest first, each dated on its own past day.
      const times = notes.body.map((n: { createdAt: string }) => new Date(n.createdAt).getTime());
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      expect(Date.now() - times[0]).toBeGreaterThan(12 * 60 * 60 * 1000);
      const rem = await request(app.getHttpServer()).get('/v1/reminders').set(h).expect(200);
      expect(rem.body.all).toHaveLength(11);
      expect(rem.body.today.filter((r: { done: boolean }) => r.done)).toHaveLength(2);
    } finally {
      routing.route = real;
    }
  });
});
