import { Injectable, Logger } from '@nestjs/common';
import type { Vehicle } from '../common/entities.js';
import { haversine } from '../common/util.js';
import { bearing, checkpoints } from '../providers/providers.js';

/**
 * Turn-by-turn guidance for a saved route. The free OpenStreetMap router follows checkpoints along the saved path
 * (with the direction of travel at each, so it keeps to that path) and returns its manoeuvres with road names.
 * When the router can't be reached, the turns are worked out from the path's own bends, without road names.
 */

export interface GuideStep {
  /** depart, turn, fork, merge, roundabout, ramp, end of road, continue, arrive */
  type: string;
  /** left, right, slight left, sharp right, straight, uturn */
  modifier?: string;
  road?: string;
  /** Roundabout exit number. */
  exit?: number;
  /** What to say and show, e.g. "Turn left onto MG Road". */
  text: string;
  /** Index into the guide's geometry where the manoeuvre happens. */
  i: number;
}

export interface Guide {
  geometry: [number, number][];
  steps: GuideStep[];
  distanceM: number;
}

type OsrmStep = {
  distance: number;
  name?: string;
  ref?: string;
  geometry: { coordinates: [number, number][] };
  maneuver: { type: string; modifier?: string; exit?: number; location: [number, number] };
};
type OsrmLeg = { steps: OsrmStep[] };

const PROFILE: Record<Vehicle, string> = { car: 'routed-car', bike2: 'routed-car', cycle: 'routed-bike', walk: 'routed-foot' };

const ordinal = (n: number) => ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'][n - 1] ?? `${n}th`;
const side = (m?: string) => (m?.includes('left') ? 'left' : m?.includes('right') ? 'right' : '');

/** The instruction for a manoeuvre, as Google Maps would phrase it. */
export function stepText(type: string, modifier?: string, road?: string, exit?: number): string {
  const onto = road ? ` onto ${road}` : '';
  const s = side(modifier);
  switch (type) {
    case 'depart':
      return road ? `Head along ${road}` : 'Head out along the route';
    case 'arrive':
      return 'You have arrived';
    case 'roundabout':
    case 'rotary':
    case 'roundabout turn':
      return exit ? `At the roundabout, take the ${ordinal(exit)} exit${onto}` : `Go through the roundabout${onto}`;
    case 'fork':
      return `Keep ${s || 'straight'}${road ? ` towards ${road}` : ''}`;
    case 'merge':
      return `Merge ${s ? `${s} ` : ''}${road ? `onto ${road}` : 'into traffic'}`.trim();
    case 'on ramp':
      return `Take the ramp${s ? ` on the ${s}` : ''}${onto}`;
    case 'off ramp':
      return `Take the exit${s ? ` on the ${s}` : ''}${onto}`;
    case 'end of road':
      return `At the end of the road, turn ${s || 'as signed'}${onto}`;
    case 'continue':
      if (modifier?.startsWith('slight')) return `Keep ${s}${onto}`;
      if (modifier === 'uturn') return `Make a U-turn${onto}`;
      return `Continue straight${onto}`;
    default:
      if (modifier === 'uturn') return `Make a U-turn${onto}`;
      if (!modifier || modifier === 'straight') return `Go straight${onto}`;
      if (modifier.startsWith('slight')) return `Slight ${s}${onto}`;
      if (modifier.startsWith('sharp')) return `Sharp ${s}${onto}`;
      return `Turn ${modifier}${onto}`;
  }
}

/** A turn's modifier from the change in heading (degrees, -180..180, positive = right). */
export function turnModifier(delta: number): string {
  const a = Math.abs(delta), dir = delta > 0 ? 'right' : 'left';
  if (a < 25) return 'straight';
  if (a < 55) return `slight ${dir}`;
  if (a < 135) return dir;
  if (a < 165) return `sharp ${dir}`;
  return 'uturn';
}

const headingChange = (from: number, to: number) => ((to - from + 540) % 360) - 180;

/** The point about `metres` along the line from index i, backwards (dir -1) or forwards (dir 1). */
function pointAway(line: [number, number][], i: number, metres: number, dir: 1 | -1): [number, number] {
  let run = 0, j = i;
  while (j + dir >= 0 && j + dir < line.length && run < metres) {
    run += haversine(line[j], line[j + dir]);
    j += dir;
  }
  return line[j];
}

/** The change of heading at index i, looking ~25 m either side so small wiggles don't count. */
function bendAt(line: [number, number][], i: number): number {
  const before = pointAway(line, i, 25, -1), after = pointAway(line, i, 25, 1);
  if (before === line[i] || after === line[i]) return 0;
  return headingChange(bearing(before, line[i]), bearing(line[i], after));
}

/** Guidance from the path's own bends: no road names, but it works without the router. */
export function guideFromBends(line: [number, number][]): Guide {
  const steps: GuideStep[] = [{ type: 'depart', text: stepText('depart'), i: 0 }];
  let lastAt = line[0];
  for (let i = 1; i < line.length - 1; i++) {
    const delta = bendAt(line, i);
    const mod = turnModifier(delta);
    // One instruction per bend: skip points within 30 m of the last turn.
    if (mod === 'straight' || mod.startsWith('slight') || haversine(lastAt, line[i]) < 30) continue;
    steps.push({ type: 'turn', modifier: mod, text: stepText('turn', mod), i });
    lastAt = line[i];
  }
  steps.push({ type: 'arrive', text: stepText('arrive'), i: line.length - 1 });
  return { geometry: line, steps, distanceM: Math.round(pathLength(line)) };
}

export function pathLength(line: [number, number][]): number {
  return line.slice(1).reduce((s, p, i) => s + haversine(line[i], p), 0);
}

/**
 * Joins the router's legs into one path with its manoeuvres. Checkpoints split the trip into legs, so each leg
 * starts with "depart" and ends with "arrive"; those in the middle are dropped, and a real turn that happened
 * right at a checkpoint is kept by checking the bend there. Plain "continue straight" and road-name changes are
 * left out: they would only add noise.
 */
export function joinLegs(legs: OsrmLeg[]): Guide {
  const geometry: [number, number][] = [];
  const steps: GuideStep[] = [];
  const add = (pts: [number, number][]) => {
    for (const p of pts) {
      const last = geometry[geometry.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) geometry.push(p);
    }
  };
  const legEnds: number[] = [];
  const all = legs.flatMap((l) => l.steps);
  let k = -1;
  legs.forEach((leg, li) => {
    leg.steps.forEach((s, si) => {
      k++;
      const first = li === 0 && si === 0;
      const last = li === legs.length - 1 && si === leg.steps.length - 1;
      const t = s.maneuver.type;
      const i = Math.max(0, geometry.length - 1);
      let road = s.name || s.ref || undefined;
      let exit = s.maneuver.exit;
      // Leaving a roundabout is part of the instruction for entering it ("take the second exit onto ...").
      if ((t === 'roundabout' || t === 'rotary') && !exit) {
        // The exit can be in the next leg when a checkpoint fell inside the roundabout.
        const out = all.slice(k + 1, k + 8).find((n) => n.maneuver.type.startsWith('exit '));
        if (out) { exit = out.maneuver.exit; road = out.name || out.ref || road; }
      }
      const noise = (t === 'depart' && !first) || (t === 'arrive' && !last) || t === 'new name' || t === 'notification' ||
        t.startsWith('exit ') || (t === 'continue' && (!s.maneuver.modifier || s.maneuver.modifier === 'straight'));
      if (!noise) {
        steps.push({ type: t, modifier: s.maneuver.modifier, road, exit, text: stepText(t, s.maneuver.modifier, road, exit), i: last ? -1 : i });
      }
      add(s.geometry.coordinates);
    });
    legEnds.push(geometry.length - 1);
  });
  // The arrive step sits at the very end.
  for (const s of steps) if (s.i === -1) s.i = geometry.length - 1;
  // A turn exactly at a checkpoint shows up only as arrive + depart: put it back from the bend.
  for (const at of legEnds.slice(0, -1)) {
    const mod = turnModifier(bendAt(geometry, at));
    if (mod === 'straight' || mod.startsWith('slight')) continue;
    if (steps.some((s) => s.type !== 'depart' && s.type !== 'arrive' && haversine(geometry[s.i], geometry[at]) < 60)) continue;
    steps.push({ type: 'turn', modifier: mod, text: stepText('turn', mod), i: at });
  }
  steps.sort((a, b) => a.i - b.i);
  return { geometry, steps, distanceM: Math.round(pathLength(geometry)) };
}

@Injectable()
export class GuideService {
  private log = new Logger('Guide');
  private cache = new Map<string, { at: number; guide: Guide }>();

  private async osrm(coords: [number, number][], bearings: (number | null)[], vehicle: Vehicle): Promise<OsrmLeg[] | null> {
    const profile = PROFILE[vehicle] ?? PROFILE.car;
    const c = coords.map((p) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`).join(';');
    const b = bearings.map((h) => (h == null ? '' : `${h},90`)).join(';');
    const url = `https://routing.openstreetmap.de/${profile}/route/v1/driving/${c}?overview=false&steps=true&geometries=geojson&continue_straight=true${bearings.some((h) => h != null) ? `&bearings=${b}` : ''}`;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': process.env.MET_USER_AGENT ?? 'EverydayBuddy/0.1' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`router returned ${res.status}`);
      const r = ((await res.json()) as { routes?: { legs: OsrmLeg[] }[] }).routes?.[0];
      return r && r.legs.length === coords.length - 1 ? r.legs : null;
    } catch (e) {
      this.log.warn(`Router unavailable: ${(e as Error).message}`);
      return null;
    }
  }

  /** Guidance along a saved path. Falls back to the path's bends if the router is down or wanders off the path. */
  async along(path: [number, number][], vehicle: Vehicle): Promise<Guide> {
    const key = `${vehicle}:${path.length}:${path[0]}:${path[path.length - 1]}:${Math.round(pathLength(path))}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.guide;
    const cps = checkpoints(path, 400, 40);
    let guide: Guide | null = null;
    if (cps.length >= 2) {
      const legs = await this.osrm(cps.map((c) => c.p), cps.map((c, i) => (i === 0 || i === cps.length - 1 ? null : c.heading)), vehicle);
      if (legs) {
        const g = joinLegs(legs);
        const want = pathLength(path);
        // The router's path must be about as long as the saved one, or it took another way.
        if (g.geometry.length >= 2 && Math.abs(g.distanceM - want) <= Math.max(300, want * 0.12)) guide = g;
      }
    }
    guide ??= guideFromBends(path);
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(key, { at: Date.now(), guide });
    return guide;
  }

  /** Guidance between two points (getting onto the route, or back to it). Null when the router is down. */
  async between(from: [number, number], to: [number, number], vehicle: Vehicle): Promise<Guide | null> {
    const legs = await this.osrm([from, to], [null, null], vehicle);
    return legs ? joinLegs(legs) : null;
  }
}

/** The index of the path point nearest to p, from index `start` on. */
export function nearestIndex(path: [number, number][], p: [number, number], start = 0): number {
  let best = start, bestD = Infinity;
  for (let i = start; i < path.length; i++) {
    const d = haversine(path[i], p);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

/** Joins a lead-in (from where the user is to the route) onto the rest of the route's guidance. */
export function prepend(lead: Guide, rest: Guide): Guide {
  const offset = lead.geometry.length - 1;
  const leadSteps = lead.steps.filter((s) => s.type !== 'arrive');
  const restSteps = rest.steps.filter((s) => s.type !== 'depart').map((s) => ({ ...s, i: s.i + offset }));
  const geometry = [...lead.geometry, ...rest.geometry.slice(1)];
  return { geometry, steps: [...leadSteps, ...restSteps], distanceM: lead.distanceM + rest.distanceM };
}

/** Joins the way to a stop onto the way from it: the stop becomes a "stop" step instead of the end of the trip. */
export function withStop(toStop: Guide, fromStop: Guide): Guide {
  const offset = toStop.geometry.length - 1;
  const lead = toStop.steps.map((s) => (s.type === 'arrive' ? { ...s, type: 'stop', text: 'You have reached your stop' } : s));
  const rest = fromStop.steps.filter((s) => s.type !== 'depart').map((s) => ({ ...s, i: s.i + offset }));
  return { geometry: [...toStop.geometry, ...fromStop.geometry.slice(1)], steps: [...lead, ...rest], distanceM: toStop.distanceM + fromStop.distanceM };
}
