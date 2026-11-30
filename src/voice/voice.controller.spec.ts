import { untilNextHour, voiceError } from './voice.controller.js';

describe('untilNextHour', () => {
  it('says how long until the hourly voice allowance resets', () => {
    expect(untilNextHour(new Date(2026, 10, 27, 15, 46))).toBe('in 14 minutes');
    expect(untilNextHour(new Date(2026, 10, 27, 15, 0))).toBe('in 60 minutes');
    expect(untilNextHour(new Date(2026, 10, 27, 15, 59))).toBe('in a minute');
  });
});

describe('voiceError', () => {
  const msg = (status: number, body: string) => {
    const e = voiceError(status, body, 'read that aloud');
    return [e.getStatus(), e.message];
  };
  it('tells a used-up allowance apart from a bad key, though both come as 401', () => {
    expect(msg(401, JSON.stringify({ detail: { status: 'quota_exceeded', message: 'x' } }))[1]).toContain("used up this month's speech allowance");
    expect(msg(401, JSON.stringify({ detail: { status: 'missing_permissions' } }))[1]).toContain("isn't allowed to make speech");
    expect(msg(401, JSON.stringify({ detail: { status: 'invalid_api_key' } }))).toEqual([503, 'Voice is not set up correctly on this server.']);
    expect(msg(401, 'not json')[0]).toBe(503);
  });
  it('asks for another voice when this one cannot be used', () => {
    expect(msg(404, '')).toEqual([400, "That voice isn't available any more. Pick another one."]);
    expect(msg(402, JSON.stringify({ detail: { status: 'paid_plan_required' } }))[0]).toBe(400);
  });
  it('says busy on 429 and try again otherwise', () => {
    expect(msg(429, '')[0]).toBe(429);
    expect(msg(500, '')[1]).toBe("Couldn't read that aloud right now. Try again in a moment.");
  });
});
