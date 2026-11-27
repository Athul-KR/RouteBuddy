import { untilNextHour } from './voice.controller.js';

describe('untilNextHour', () => {
  it('says how long until the hourly voice allowance resets', () => {
    expect(untilNextHour(new Date(2026, 10, 27, 15, 46))).toBe('in 14 minutes');
    expect(untilNextHour(new Date(2026, 10, 27, 15, 0))).toBe('in 60 minutes');
    expect(untilNextHour(new Date(2026, 10, 27, 15, 59))).toBe('in a minute');
  });
});
