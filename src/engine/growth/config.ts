/** Growth configuration: defaults, validation and the editable scenario presets. */
import { z } from 'zod';
import type { GrowthConfig } from './types';

export const MAX_DAYS = 1825;
export const MAX_USERS = 1e10;

/** Hours of day that carry the peak for each pattern. */
export const PEAK_HOURS: Record<GrowthConfig['traffic']['pattern'], number[]> = {
  uniform: [],
  business: [9, 10, 11, 12, 13, 14, 15, 16, 17],
  peak: [19, 20],
};

/** Largest peak multiplier that still conserves the day's request volume. */
export function maxPeakMultiplier(pattern: GrowthConfig['traffic']['pattern']): number {
  const n = PEAK_HOURS[pattern].length;
  return n === 0 ? 1 : 24 / n;
}

export const DEFAULT_THRESHOLDS: GrowthConfig['thresholds'] = {
  cpuPct: { warn: 70, crit: 85 },
  memoryPct: { warn: 75, crit: 90 },
  throughputPct: { warn: 75, crit: 90 },
  connectionsPct: { warn: 70, crit: 90 },
  bandwidthPct: { warn: 70, crit: 90 },
  storagePct: { warn: 70, crit: 85, emergency: 95 },
  cacheMemoryPct: { warn: 85, crit: 100 },
  queueWaitSec: { warn: 60, crit: 600 },
  errorPct: { warn: 1, crit: 5 },
};

export function defaultGrowthConfig(): GrowthConfig {
  return {
    version: 1,
    name: 'Growth run',
    durationDays: 90,
    granularity: 'adaptive',
    seed: 1,
    users: {
      initial: 10_000,
      model: 'exponential',
      linearPerDay: 500,
      exponentialDailyPct: 2,
      intervals: [
        { fromDay: 1, toDay: 10, dailyPct: 2 },
        { fromDay: 11, toDay: 20, dailyPct: 5 },
        { fromDay: 21, toDay: 30, dailyPct: 10 },
      ],
    },
    activity: {
      dauPct: 20,
      sessionsPerActiveUser: 3,
      requestsPerSession: 20,
      concurrentPct: 10,
      requestKB: 2,
      responseKB: 20,
      writePct: 20,
    },
    traffic: {
      pattern: 'peak',
      peakMultiplier: 4,
      weekendMultiplier: 0.8,
      noisePct: 5,
      events: [],
    },
    data: {
      recordKB: 2,
      indexOverheadPct: 30,
      deletePct: 0,
      retentionDays: 0,
      archiveAfterDays: 0,
    },
    requestTimeoutSec: 30,
    thresholds: structuredClone(DEFAULT_THRESHOLDS),
    changes: [],
  };
}

const finite = z.number().finite();
const nonNeg = finite.nonnegative();
const pct = finite.min(0).max(100);
const day = finite.int().min(1).max(MAX_DAYS);
const band = z.object({ warn: nonNeg, crit: nonNeg });

const schema = z.object({
  version: z.literal(1),
  name: z.string().max(200),
  durationDays: day,
  granularity: z.enum(['adaptive', 'daily', 'hourly']),
  seed: finite.int().nonnegative(),
  users: z.object({
    initial: nonNeg.max(MAX_USERS),
    model: z.enum(['linear', 'exponential', 'custom']),
    linearPerDay: finite.min(-MAX_USERS).max(MAX_USERS),
    exponentialDailyPct: finite.min(-100).max(100),
    intervals: z
      .array(z.object({ fromDay: day, toDay: day, dailyPct: finite.min(-100).max(100) }))
      .max(100),
  }),
  activity: z.object({
    dauPct: pct,
    sessionsPerActiveUser: nonNeg.max(1000),
    requestsPerSession: nonNeg.max(100_000),
    concurrentPct: pct,
    requestKB: nonNeg.max(1_000_000),
    responseKB: nonNeg.max(1_000_000),
    writePct: pct,
  }),
  traffic: z.object({
    pattern: z.enum(['uniform', 'business', 'peak']),
    peakMultiplier: finite.min(1).max(12),
    weekendMultiplier: nonNeg.max(20),
    noisePct: finite.min(0).max(90),
    events: z
      .array(
        z.object({
          kind: z.enum(['spike', 'campaign', 'season']),
          startDay: day,
          durationDays: day,
          startHour: finite.int().min(0).max(23),
          durationHours: finite.int().min(1).max(24),
          multiplier: nonNeg.max(1000),
        }),
      )
      .max(100),
  }),
  data: z.object({
    recordKB: nonNeg.max(1_000_000),
    indexOverheadPct: finite.min(0).max(1000),
    deletePct: pct,
    retentionDays: finite.int().min(0).max(36_500),
    archiveAfterDays: finite.int().min(0).max(36_500),
  }),
  requestTimeoutSec: finite.positive().max(3600),
  thresholds: z.object({
    cpuPct: band,
    memoryPct: band,
    throughputPct: band,
    connectionsPct: band,
    bandwidthPct: band,
    storagePct: band.extend({ emergency: nonNeg }),
    cacheMemoryPct: band,
    queueWaitSec: band,
    errorPct: band,
  }),
  changes: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('set'),
          day,
          nodeId: z.string().min(1),
          field: z.string().min(1).max(60),
          value: finite,
        }),
        z.object({
          kind: z.literal('outage'),
          day,
          nodeId: z.string().min(1),
          durationDays: day,
        }),
        z.object({ kind: z.literal('throttle'), day, maxRps: nonNeg }),
      ]),
    )
    .max(200),
});

export type ConfigCheck =
  | { ok: true; config: GrowthConfig }
  | { ok: false; errors: string[] };

export function validateGrowthConfig(input: unknown): ConfigCheck {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.slice(0, 8).map((i) => `${i.path.join('.')}: ${i.message}`),
    };
  }
  const config = parsed.data as GrowthConfig;
  const errors: string[] = [];

  const max = maxPeakMultiplier(config.traffic.pattern);
  if (config.traffic.pattern !== 'uniform' && config.traffic.peakMultiplier > max) {
    errors.push(
      `traffic.peakMultiplier: the ${config.traffic.pattern} pattern can peak at most ${max.toFixed(1)}× the daily average. Use a traffic spike event for more.`,
    );
  }
  if (config.users.model === 'custom') {
    for (const i of config.users.intervals) {
      if (i.toDay < i.fromDay) errors.push(`users.intervals: day ${i.fromDay}–${i.toDay} runs backwards.`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, config };
}

export interface ScenarioPreset {
  id: string;
  name: string;
  description: string;
  apply: (base: GrowthConfig) => GrowthConfig;
}

function patch(
  base: GrowthConfig,
  p: {
    name: string;
    durationDays: number;
    users: Partial<GrowthConfig['users']>;
    activity: Partial<GrowthConfig['activity']>;
    traffic: Partial<GrowthConfig['traffic']>;
    data: Partial<GrowthConfig['data']>;
  },
): GrowthConfig {
  return {
    ...base,
    name: p.name,
    durationDays: p.durationDays,
    users: { ...base.users, ...p.users },
    activity: { ...base.activity, ...p.activity },
    traffic: { ...base.traffic, events: [], ...p.traffic },
    data: { ...base.data, ...p.data },
    changes: [],
  };
}

const event = (e: Partial<GrowthConfig['traffic']['events'][number]>) => ({
  kind: 'campaign' as const,
  startDay: 1,
  durationDays: 1,
  startHour: 12,
  durationHours: 2,
  multiplier: 2,
  ...e,
});

/** Starting points only — every field stays editable and the design is untouched. */
export const SCENARIO_PRESETS: ScenarioPreset[] = [
  {
    id: 'startup',
    name: 'Early-stage startup',
    description: 'Small base, moderate linear growth, little data to start with.',
    apply: (b) =>
      patch(b, {
        name: 'Early-stage startup',
        durationDays: 180,
        users: { initial: 2_000, model: 'linear', linearPerDay: 150 },
        activity: { dauPct: 25, sessionsPerActiveUser: 2, requestsPerSession: 15, writePct: 15, responseKB: 15 },
        traffic: { pattern: 'business', peakMultiplier: 2, weekendMultiplier: 0.6, noisePct: 10 },
        data: { recordKB: 2, retentionDays: 0 },
      }),
  },
  {
    id: 'saas',
    name: 'Rapidly growing SaaS',
    description: 'Compounding user growth, daily actives and API traffic climbing together.',
    apply: (b) =>
      patch(b, {
        name: 'Rapidly growing SaaS',
        durationDays: 365,
        users: { initial: 10_000, model: 'exponential', exponentialDailyPct: 0.65 },
        activity: { dauPct: 35, sessionsPerActiveUser: 4, requestsPerSession: 40, writePct: 25, responseKB: 12 },
        traffic: { pattern: 'business', peakMultiplier: 2.4, weekendMultiplier: 0.45, noisePct: 8 },
        data: { recordKB: 3, indexOverheadPct: 40 },
      }),
  },
  {
    id: 'flash-sale',
    name: 'E-commerce flash sale',
    description: 'Ordinary days, then a sharp spike with heavy writes.',
    apply: (b) =>
      patch(b, {
        name: 'E-commerce flash sale',
        durationDays: 30,
        users: { initial: 50_000, model: 'linear', linearPerDay: 500 },
        activity: { dauPct: 15, sessionsPerActiveUser: 2, requestsPerSession: 25, concurrentPct: 25, writePct: 35 },
        traffic: {
          pattern: 'peak',
          peakMultiplier: 4,
          weekendMultiplier: 1.3,
          noisePct: 5,
          events: [
            event({ kind: 'spike', startDay: 14, startHour: 12, durationHours: 3, multiplier: 12 }),
            event({ kind: 'campaign', startDay: 14, durationDays: 3, multiplier: 2 }),
          ],
        },
        data: { recordKB: 4 },
      }),
  },
  {
    id: 'fintech',
    name: 'Fintech payment platform',
    description: 'Write-heavy transactions, everything retained, month-end surges.',
    apply: (b) =>
      patch(b, {
        name: 'Fintech payment platform',
        durationDays: 365,
        users: { initial: 25_000, model: 'exponential', exponentialDailyPct: 0.5 },
        activity: { dauPct: 20, sessionsPerActiveUser: 2, requestsPerSession: 12, writePct: 55, responseKB: 4 },
        traffic: {
          pattern: 'business',
          peakMultiplier: 2.2,
          weekendMultiplier: 0.7,
          noisePct: 5,
          events: [event({ kind: 'campaign', startDay: 28, durationDays: 3, multiplier: 2 })],
        },
        data: { recordKB: 4, indexOverheadPct: 60, retentionDays: 0, archiveAfterDays: 180 },
      }),
  },
  {
    id: 'media',
    name: 'Media and content platform',
    description: 'Read-heavy, large responses, one piece of content going viral.',
    apply: (b) =>
      patch(b, {
        name: 'Media and content platform',
        durationDays: 90,
        users: { initial: 100_000, model: 'exponential', exponentialDailyPct: 1 },
        activity: { dauPct: 30, sessionsPerActiveUser: 3, requestsPerSession: 30, writePct: 3, responseKB: 250 },
        traffic: {
          pattern: 'peak',
          peakMultiplier: 5,
          weekendMultiplier: 1.4,
          noisePct: 15,
          events: [event({ kind: 'spike', startDay: 40, startHour: 19, durationHours: 4, multiplier: 6 })],
        },
        data: { recordKB: 200, indexOverheadPct: 5 },
      }),
  },
  {
    id: 'enterprise',
    name: 'Enterprise microservices',
    description: 'Business-hours load across many services sharing data stores.',
    apply: (b) =>
      patch(b, {
        name: 'Enterprise microservices',
        durationDays: 365,
        users: { initial: 40_000, model: 'linear', linearPerDay: 300 },
        activity: { dauPct: 60, sessionsPerActiveUser: 5, requestsPerSession: 30, writePct: 30, responseKB: 10 },
        traffic: {
          pattern: 'business',
          peakMultiplier: 2.5,
          weekendMultiplier: 0.25,
          noisePct: 5,
          events: [event({ kind: 'season', startDay: 300, durationDays: 60, multiplier: 1.8 })],
        },
        data: { recordKB: 3, retentionDays: 365 },
      }),
  },
];
