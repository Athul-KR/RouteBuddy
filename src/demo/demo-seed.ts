import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import bcrypt from 'bcryptjs';
import { Repository } from 'typeorm';
import { AppNotification, DEFAULT_SETTINGS, Reminder, SavedRoute, User, WaterLog, type Vehicle } from '../common/entities.js';
import { today } from '../common/util.js';
import { RoutingProvider } from '../providers/providers.js';
import { daysBefore } from '../reminders/water.js';

/** Places in Kochi the demo account's routes use. */
const HOME = { name: 'Home, Edappally', lat: 10.0261, lon: 76.3086 };
const OFFICE = { name: 'Infopark, Kakkanad', lat: 10.0107, lon: 76.3636 };
const BEACH = { name: 'Fort Kochi Beach', lat: 9.9658, lon: 76.2421 };

const ROUTES: { name: string; from: typeof HOME; to: typeof HOME; vehicle: Vehicle; days: number[]; departTime: string }[] = [
  { name: 'Morning commute', from: HOME, to: OFFICE, vehicle: 'car', days: [1, 2, 3, 4, 5], departTime: '08:45' },
  { name: 'Back home', from: OFFICE, to: HOME, vehicle: 'car', days: [1, 2, 3, 4, 5], departTime: '18:15' },
  { name: 'Weekend ride', from: HOME, to: BEACH, vehicle: 'bike2', days: [0, 6], departTime: '16:30' },
];

/** Millilitres drunk 1 to 6 days ago (yesterday first): the goal met on most days, one short day breaking the streak. */
const PAST_WATER = [2600, 2900, 2500, 1750, 2650, 2250];
/** Today's drinks so far, so Home shows progress. */
const TODAY_WATER = [250, 300, 250, 250];

/** Alerts from the last few days: [days ago, route name, type, title, body]. */
const PAST_ALERTS: [number, string, string, string, string][] = [
  [1, 'Morning commute', 'commute', 'Slow traffic on Morning commute', 'About 12 min slower than usual near Edappally junction. Leave by 8:30 AM.'],
  [2, 'Back home', 'weather', 'Rain before your trip', 'Take an umbrella or rain gear for Back home.'],
  [3, 'Back home', 'commute', 'Road closed on Back home', 'Closure on Seaport–Airport Road. The bypass through Kakkanad adds about 6 min.'],
  [5, 'Morning commute', 'weather', 'Rain before your trip', 'Take an umbrella or rain gear for Morning commute.'],
  [6, 'Weekend ride', 'commute', 'Slow traffic on Weekend ride', 'Queues on Thevara Ferry Road. About 9 min slower than usual.'],
];

/** One-off reminders from earlier days, all done: [days ago, time, title, priority]. */
const PAST_REMINDERS: [number, string, string, string][] = [
  [1, '11:00', 'Doctor appointment', 'high'],
  [1, '19:00', 'Pick up dry cleaning', 'low'],
  [2, '17:30', 'Pay mobile recharge', 'medium'],
  [3, '10:00', 'Submit expense report', 'high'],
  [5, '18:00', 'Gym trial session', 'medium'],
];

const TODAY_REMINDERS: { title: string; time: string; repeat: 'once' | 'daily'; priority: string; note?: string; done?: boolean }[] = [
  { title: 'Take vitamins', time: '08:00', repeat: 'daily', priority: 'medium', done: true },
  { title: 'Team stand-up call', time: '10:00', repeat: 'once', priority: 'high', note: 'Share the sprint update', done: true },
  { title: 'Pay KSEB electricity bill', time: '13:00', repeat: 'once', priority: 'high', note: 'Due this week' },
  { title: 'Evening walk', time: '18:45', repeat: 'daily', priority: 'low' },
  { title: 'Buy milk and vegetables', time: '19:30', repeat: 'once', priority: 'medium', note: 'Supermarket near Edappally' },
  { title: 'Call Amma', time: '20:30', repeat: 'daily', priority: 'medium' },
];

/**
 * A demo account with a week of history, for showing the app. Off unless DEMO_EMAIL and DEMO_PASSWORD are set.
 *
 * Runs at every start and only adds what is missing, so it recreates the account after the database is wiped
 * (SQLite on a host like Render) and fills in days that have no data yet. It never changes data that is there.
 */
@Injectable()
export class DemoSeed implements OnApplicationBootstrap {
  private readonly log = new Logger(DemoSeed.name);

  constructor(
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(SavedRoute) private routes: Repository<SavedRoute>,
    @InjectRepository(Reminder) private reminders: Repository<Reminder>,
    @InjectRepository(WaterLog) private water: Repository<WaterLog>,
    @InjectRepository(AppNotification) private notes: Repository<AppNotification>,
    private routing: RoutingProvider,
  ) {}

  async onApplicationBootstrap() {
    const email = process.env.DEMO_EMAIL?.trim();
    const password = process.env.DEMO_PASSWORD;
    if (!email || !password) return;
    try {
      await this.seed(email, password, process.env.DEMO_NAME?.trim() || 'James Mathew');
    } catch (e) {
      // A demo account must never stop the server from starting.
      this.log.warn(`Demo account not set up: ${(e as Error).message}`);
    }
  }

  async seed(email: string, password: string, name = 'James Mathew') {
    email = email.toLowerCase();
    let user = await this.users.findOneBy({ email });
    if (!user) {
      user = await this.users.save(
        this.users.create({
          email, name, passwordHash: await bcrypt.hash(password, 10), city: 'Kochi', lat: HOME.lat, lon: HOME.lon,
          settings: { ...DEFAULT_SETTINGS, newsTopics: ['Local', 'Kerala', 'India', 'Sports'], walkReminder: true, wakeEnd: '22:00' },
        }),
      );
      this.log.log(`Demo account created: user ${user.id}`);
    }
    const userId = user.id;
    const d = today();

    // Routes, planned once each; one that can't be planned now is left for the next start.
    const have = new Set((await this.routes.findBy({ userId })).map((r) => r.name));
    for (const r of ROUTES.filter((x) => !have.has(x.name))) {
      try {
        const path = await this.routing.route([r.from.lon, r.from.lat], [r.to.lon, r.to.lat], r.vehicle);
        await this.routes.save(
          this.routes.create({
            userId, name: r.name, vehicle: r.vehicle, days: r.days, departTime: r.departTime, thresholdMin: 10,
            fromName: r.from.name, fromLat: r.from.lat, fromLon: r.from.lon, toName: r.to.name, toLat: r.to.lat, toLon: r.to.lon,
            geometry: path.geometry, usualMin: path.minutes, distanceKm: path.distanceKm,
          }),
        );
      } catch (e) {
        this.log.warn(`Demo route "${r.name}" not planned: ${(e as Error).message}`);
      }
    }
    const routeId = new Map((await this.routes.findBy({ userId })).map((r) => [r.name, r.id]));

    // Water: each past day with nothing logged gets its total as glasses through the day; today too, if empty.
    const logged = new Set((await this.water.findBy({ userId })).map((w) => w.date));
    for (let i = 1; i <= PAST_WATER.length; i++) {
      const day = daysBefore(d, i);
      if (logged.has(day)) continue;
      let left = PAST_WATER[i - 1];
      while (left > 0) {
        const ml = Math.min(left, left >= 600 ? 300 : left);
        await this.water.save(this.water.create({ userId, date: day, ml }));
        left -= ml;
      }
    }
    if (!logged.has(d)) for (const ml of TODAY_WATER) await this.water.save(this.water.create({ userId, date: d, ml }));

    // Reminders: today's list and the past one-offs, each added once (matched by title and date).
    const existing = await this.reminders.findBy({ userId });
    const has = (title: string, date?: string) => existing.some((r) => r.title === title && (date === undefined || r.date === date));
    for (const r of TODAY_REMINDERS) {
      const date = r.repeat === 'once' ? d : undefined;
      if (has(r.title, r.repeat === 'once' ? d : undefined)) continue;
      await this.reminders.save(
        this.reminders.create({ userId, title: r.title, time: r.time, repeat: r.repeat, priority: r.priority, note: r.note ?? null, date, doneOn: r.done ? d : undefined, notify: true }),
      );
    }
    for (const [ago, time, title, priority] of PAST_REMINDERS) {
      const date = daysBefore(d, ago);
      if (has(title, date)) continue;
      await this.reminders.save(this.reminders.create({ userId, title, time, repeat: 'once', priority, date, doneOn: date, notify: true }));
    }

    // Alerts from earlier days, dated when they would have come (before the trip), older ones already read.
    for (const [ago, route, type, title, body] of PAST_ALERTS) {
      const dedupeKey = `demo:${userId}:${daysBefore(d, ago)}:${type}:${route}`;
      if (await this.notes.existsBy({ dedupeKey })) continue;
      const depart = ROUTES.find((r) => r.name === route)?.departTime ?? '08:45';
      const saved = await this.notes.save(
        this.notes.create({ userId, routeId: routeId.get(route), type, title, body, dedupeKey, read: ago > 1 }),
      );
      // The time it would have been sent: 45 minutes before leaving, India time.
      const at = new Date(`${daysBefore(d, ago)}T${depart}:00+05:30`);
      at.setMinutes(at.getMinutes() - 45);
      await this.notes.update(saved.id, { createdAt: at });
    }
  }
}
