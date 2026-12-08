/** Users → active users → request volume → intra-day rate segments. Pure. */
import { mulberry32 } from '../rng';
import { MAX_USERS, PEAK_HOURS } from './config';
import type { GrowthConfig } from './types';

const clampUsers = (u: number) => (Number.isFinite(u) ? Math.min(MAX_USERS, Math.max(0, u)) : MAX_USERS);

/** Registered users on each day; index 0 is day 1 and equals the initial base. */
export function userSeries(cfg: GrowthConfig): number[] {
  const { users, durationDays } = cfg;
  const out: number[] = [];
  let u = clampUsers(users.initial);
  for (let day = 1; day <= durationDays; day++) {
    const t = day - 1;
    if (users.model === 'linear') {
      u = clampUsers(users.initial + users.linearPerDay * t);
    } else if (users.model === 'exponential') {
      u = clampUsers(users.initial * Math.pow(1 + users.exponentialDailyPct / 100, t));
    } else if (t > 0) {
      const iv = users.intervals.find((i) => day >= i.fromDay && day <= i.toDay);
      u = clampUsers(u * (1 + (iv?.dailyPct ?? 0) / 100));
    }
    out.push(u);
  }
  return out;
}

export function activeUsers(cfg: GrowthConfig, users: number): number {
  return users * (cfg.activity.dauPct / 100);
}

export function requestsPerActiveUser(cfg: GrowthConfig): number {
  return cfg.activity.sessionsPerActiveUser * cfg.activity.requestsPerSession;
}

/**
 * Day-level volume multiplier: weekend variation, seeded noise, campaigns and
 * seasons. Computed once for the whole run so it does not depend on how finely
 * each day is later sliced.
 */
export function dayMultipliers(cfg: GrowthConfig): number[] {
  const rng = mulberry32(cfg.seed);
  const noise = cfg.traffic.noisePct / 100;
  return Array.from({ length: cfg.durationDays }, (_, i) => {
    const day = i + 1;
    const weekday = i % 7; // day 1 is a Monday
    let m = weekday >= 5 ? cfg.traffic.weekendMultiplier : 1;
    const r = rng.next();
    m *= 1 + noise * (2 * r - 1);
    for (const e of cfg.traffic.events) {
      if (e.kind === 'spike') continue;
      const offset = day - e.startDay;
      if (offset < 0 || offset >= e.durationDays) continue;
      if (e.kind === 'campaign') m *= e.multiplier;
      else {
        // season: smooth rise to the multiplier at mid-window, and back
        const shape = Math.sin((Math.PI * (offset + 0.5)) / e.durationDays);
        m *= 1 + (e.multiplier - 1) * shape;
      }
    }
    return Math.max(0, m);
  });
}

/** 24 weights with mean 1 (so the day's volume is unchanged by the pattern). */
export function hourWeights(cfg: GrowthConfig): number[] {
  const peaks = PEAK_HOURS[cfg.traffic.pattern];
  if (peaks.length === 0) return new Array<number>(24).fill(1);
  const m = cfg.traffic.peakMultiplier;
  const off = Math.max(0, (24 - peaks.length * m) / (24 - peaks.length));
  return Array.from({ length: 24 }, (_, h) => (peaks.includes(h) ? m : off));
}

export interface Segment {
  /** Seconds from the start of the day. */
  start: number;
  duration: number;
  /** Multiple of the day's average rate. */
  weight: number;
  /** Weight relative to the pattern peak — drives concurrent connections. */
  presence: number;
}

function spikeOn(cfg: GrowthConfig, day: number, hour: number): number {
  let m = 1;
  for (const e of cfg.traffic.events) {
    if (e.kind !== 'spike' || e.startDay !== day) continue;
    if (hour >= e.startHour && hour < e.startHour + e.durationHours) m *= e.multiplier;
  }
  return m;
}

export function hasSpike(cfg: GrowthConfig, day: number): boolean {
  return cfg.traffic.events.some((e) => e.kind === 'spike' && e.startDay === day);
}

export function hourlySegments(cfg: GrowthConfig, day: number): Segment[] {
  const w = hourWeights(cfg);
  const max = Math.max(...w) || 1;
  return w.map((weight, h) => {
    const spike = spikeOn(cfg, day, h);
    return { start: h * 3600, duration: 3600, weight: weight * spike, presence: (weight / max) * spike };
  });
}

/**
 * The coarse view of a day: one block per distinct rate level (off-peak, peak,
 * and any spike). Volume matches the hourly view exactly; only the ordering is
 * lost, with the busiest block last.
 */
export function dailySegments(cfg: GrowthConfig, day: number): Segment[] {
  const blocks = new Map<string, Segment>();
  for (const s of hourlySegments(cfg, day)) {
    const key = `${s.weight.toFixed(9)}|${s.presence.toFixed(9)}`;
    const b = blocks.get(key);
    if (b) b.duration += s.duration;
    else blocks.set(key, { ...s, start: 0 });
  }
  const sorted = [...blocks.values()].sort((a, b) => a.weight - b.weight);
  let t = 0;
  for (const b of sorted) {
    b.start = t;
    t += b.duration;
  }
  return sorted;
}
