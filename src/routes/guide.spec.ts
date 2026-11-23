import { describe, expect, it } from 'vitest';
import { guideFromBends, joinLegs, nearestIndex, prepend, stepText, turnModifier, withStop } from './guide.js';

const step = (type: string, coords: [number, number][], modifier?: string, name = '') => ({
  distance: 0, name, geometry: { coordinates: coords }, maneuver: { type, modifier, location: coords[0] },
});

describe('guide', () => {
  it('phrases manoeuvres', () => {
    expect(stepText('turn', 'left', 'MG Road')).toBe('Turn left onto MG Road');
    expect(stepText('roundabout', 'right', 'NH 66', 2)).toBe('At the roundabout, take the second exit onto NH 66');
    expect(stepText('fork', 'slight right')).toBe('Keep right');
    expect(stepText('end of road', 'left')).toBe('At the end of the road, turn left');
    expect(stepText('arrive')).toBe('You have arrived');
  });

  it('names a turn from the change of heading', () => {
    expect(turnModifier(10)).toBe('straight');
    expect(turnModifier(-40)).toBe('slight left');
    expect(turnModifier(90)).toBe('right');
    expect(turnModifier(-150)).toBe('sharp left');
    expect(turnModifier(178)).toBe('uturn');
  });

  it('finds the turns in a path without the router', () => {
    // East 220 m, then north 220 m: one left turn.
    const line: [number, number][] = [[76.9, 8.5], [76.901, 8.5], [76.902, 8.5], [76.902, 8.501], [76.902, 8.502]];
    const g = guideFromBends(line);
    expect(g.steps.map((s) => s.type)).toEqual(['depart', 'turn', 'arrive']);
    expect(g.steps[1]).toMatchObject({ modifier: 'left', i: 2 });
  });

  it('joins router legs, dropping the checkpoint stops but keeping a turn made at one', () => {
    const legs = [
      { steps: [step('depart', [[76.9, 8.5], [76.901, 8.5]], undefined, 'A Road'), step('new name', [[76.901, 8.5], [76.902, 8.5]]), step('arrive', [[76.902, 8.5]])] },
      { steps: [step('depart', [[76.902, 8.5], [76.902, 8.501]]), step('turn', [[76.902, 8.501], [76.903, 8.501]], 'right', 'B Road'), step('arrive', [[76.903, 8.501]])] },
    ];
    const g = joinLegs(legs);
    expect(g.geometry).toHaveLength(5);
    expect(g.steps.map((s) => s.text)).toEqual(['Head along A Road', 'Turn left', 'Turn right onto B Road', 'You have arrived']);
    expect(g.steps[3].i).toBe(4);
  });

  it('prepends a lead-in onto the route', () => {
    const lead = guideFromBends([[0, 0], [0, 0.001]]);
    const rest = guideFromBends([[0, 0.001], [0.001, 0.001], [0.002, 0.001]]);
    const g = prepend(lead, rest);
    expect(g.geometry).toHaveLength(4);
    expect(g.steps.map((s) => s.type)).toEqual(['depart', 'arrive']);
    expect(g.steps[1].i).toBe(3);
    expect(nearestIndex(g.geometry, [0.0021, 0.001])).toBe(3);
    expect(nearestIndex(g.geometry, [0, 0], 2)).toBe(2);
  });

  it('makes a stop part of the trip', () => {
    const g = withStop(guideFromBends([[0, 0], [0, 0.001]]), guideFromBends([[0, 0.001], [0.001, 0.001]]));
    expect(g.geometry).toHaveLength(3);
    expect(g.steps.map((s) => s.type)).toEqual(['depart', 'stop', 'arrive']);
    expect(g.steps.map((s) => s.i)).toEqual([0, 1, 2]);
  });
});
