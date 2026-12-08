/**
 * Growth Simulation data model.
 *
 * The growth engine answers "does this architecture survive N days of growth?".
 * It reuses the component models for per-node queueing maths and adds the state
 * a steady-state solve cannot hold: accumulated storage, queue backlogs,
 * autoscaling in flight, scheduled changes and failures over time.
 *
 * Units: rates are per second, times in seconds, sizes in KB / GB (decimal),
 * fractions are 0..1. Config percentages are written 0..100 (`...Pct`).
 */
import type { EdgeSpec, NodeSpec } from '../types';

export type GrowthModelKind = 'linear' | 'exponential' | 'custom';
export type Granularity = 'adaptive' | 'daily' | 'hourly';
export type TrafficPattern = 'uniform' | 'business' | 'peak';
export type TrafficEventKind = 'spike' | 'campaign' | 'season';

export interface GrowthInterval {
  fromDay: number;
  toDay: number;
  dailyPct: number;
}

export interface TrafficEvent {
  kind: TrafficEventKind;
  /** 1-based simulated day the event starts. */
  startDay: number;
  /** Campaigns / seasons: length in days. Spikes: ignored (single day). */
  durationDays: number;
  /** Spikes only: hour of day 0..23 and length in hours. */
  startHour: number;
  durationHours: number;
  multiplier: number;
}

/** A change applied part-way through a run — a recovery action or a failure. */
export type ScheduledChange =
  | { kind: 'set'; day: number; nodeId: string; field: string; value: number }
  | { kind: 'outage'; day: number; nodeId: string; durationDays: number }
  | { kind: 'throttle'; day: number; maxRps: number };

export interface Band {
  warn: number;
  crit: number;
}

export interface Thresholds {
  cpuPct: Band;
  memoryPct: Band;
  throughputPct: Band;
  connectionsPct: Band;
  bandwidthPct: Band;
  storagePct: Band & { emergency: number };
  cacheMemoryPct: Band;
  queueWaitSec: Band;
  errorPct: Band;
}

export interface GrowthConfig {
  version: 1;
  name: string;
  durationDays: number;
  granularity: Granularity;
  seed: number;
  users: {
    initial: number;
    model: GrowthModelKind;
    linearPerDay: number;
    exponentialDailyPct: number;
    intervals: GrowthInterval[];
  };
  activity: {
    dauPct: number;
    sessionsPerActiveUser: number;
    requestsPerSession: number;
    /** Share of daily actives connected at the peak hour. */
    concurrentPct: number;
    requestKB: number;
    responseKB: number;
    writePct: number;
  };
  traffic: {
    pattern: TrafficPattern;
    /** Peak-hour rate ÷ daily average. Daily volume is preserved. */
    peakMultiplier: number;
    weekendMultiplier: number;
    noisePct: number;
    events: TrafficEvent[];
  };
  /** Defaults for every data store; a node's own `growth` block overrides. */
  data: {
    recordKB: number;
    indexOverheadPct: number;
    deletePct: number;
    /** 0 = keep forever. */
    retentionDays: number;
    /** 0 = never archive. */
    archiveAfterDays: number;
  };
  requestTimeoutSec: number;
  thresholds: Thresholds;
  changes: ScheduledChange[];
}

export type Severity = 'healthy' | 'warning' | 'critical' | 'failed';

export const SEVERITY_RANK: Record<Severity, number> = {
  healthy: 0,
  warning: 1,
  critical: 2,
  failed: 3,
};

export type Resource =
  | 'cpu'
  | 'memory'
  | 'throughput'
  | 'connections'
  | 'storage'
  | 'bandwidth'
  | 'cacheMemory'
  | 'backlog'
  | 'availability'
  | 'dependency';

/** One component on one simulated day (peak-of-day unless noted). */
export interface NodeDay {
  inRps: number;
  outRps: number;
  readOps: number;
  writeOps: number;
  /** Peak offered ÷ capacity. `null` when the component has no finite capacity. */
  utilization: number | null;
  cpuPct: number | null;
  memoryPct: number | null;
  connections: number | null;
  connectionsPct: number | null;
  bandwidthPct: number | null;
  storageGB: number | null;
  storagePct: number | null;
  archiveGB: number | null;
  cacheMemoryPct: number | null;
  hitRatio: number | null;
  backlog: number | null;
  queueWaitSec: number | null;
  /** Messages lost to overflow / expiry / dead-letter this day. */
  lost: number;
  instances: number;
  latencyMean: number;
  latencyP95: number;
  latencyP99: number;
  /** Volume-weighted share of requests to this node that failed (including dependencies). */
  errorRate: number;
  /** Peak share rejected by this node itself. */
  rejectRate: number;
  retryFactor: number;
  status: Severity;
}

export interface EdgeDay {
  flow: number;
  retryFactor: number;
  errorRate: number;
}

export interface DayRecord {
  day: number;
  granularity: 'daily' | 'hourly';
  users: number;
  activeUsers: number;
  requests: number;
  avgRps: number;
  peakRps: number;
  servedPeakRps: number;
  failedRequests: number;
  errorRate: number;
  latencyMean: number;
  latencyP95: number;
  latencyP99: number;
  /** Largest peak utilisation across components. */
  maxUtilization: number;
  /** Entry RPS the busiest component could take at today's traffic shape. */
  supportedRps: number | null;
  storageGB: number;
  backlog: number;
  instances: number;
  cost: number | null;
  nodes: Record<string, NodeDay>;
  edges: Record<string, EdgeDay>;
}

export interface GrowthEvent {
  day: number;
  hour: number;
  nodeId: string | null;
  resource: Resource | 'scaling' | 'change' | 'traffic';
  severity: Severity | 'info' | 'recovery';
  message: string;
}

export interface Issue {
  id: string;
  nodeId: string;
  label: string;
  resource: Resource;
  severity: Severity;
  /** First day each level was reached. */
  firstWarningDay: number | null;
  firstCriticalDay: number | null;
  firstFailedDay: number | null;
  firstDay: number;
  firstHour: number;
  peakValue: number;
  peakDay: number;
  what: string;
  why: string;
  impact: {
    systemErrorRate: number;
    p99: number;
    rejectRate: number;
    lost: number;
  };
  /** Callers, direct and transitive. */
  upstream: string[];
  downstream: string[];
  /** Components whose failures trace back to this one, nearest first. */
  cascade: string[];
}

export interface DesignChange {
  addNodes: NodeSpec[];
  addEdges: EdgeSpec[];
  removeEdges: string[];
  nodeParams: { id: string; patch: Record<string, unknown> }[];
  edgeParams: { id: string; patch: Record<string, unknown> }[];
}

export interface Recommendation {
  id: string;
  issueId: string;
  title: string;
  severity: Severity;
  nodeId: string;
  rootCause: string;
  metrics: string[];
  action: string;
  expected: string;
  tradeoffs: string[];
  costNote: string;
  confidence: 'high' | 'medium' | 'low';
  related: string[];
  /** `null` ⇒ cannot be applied safely; `manual` says why and how. */
  change: DesignChange | null;
  manual?: string;
}

export interface Verdict {
  survives: boolean;
  headline: string;
  /** First day something failed outright, or error rate crossed the critical line. */
  breakDay: number | null;
  breakNodeId: string | null;
}

export interface Summary {
  totalRequests: number;
  failedRequests: number;
  peakRps: number;
  supportedRpsFinal: number | null;
  meanLatency: number;
  peakP99: number;
  maxErrorRate: number;
  errorRate: number;
  maxStoragePct: number | null;
  finalStorageGB: number;
  maxBacklog: number;
  lostMessages: number;
  failureEvents: number;
  bottlenecks: number;
  peakInstances: number;
  totalCost: number | null;
}

export interface GrowthResult {
  config: GrowthConfig;
  days: DayRecord[];
  events: GrowthEvent[];
  issues: Issue[];
  recommendations: Recommendation[];
  verdict: Verdict;
  summary: Summary;
  /** Defaults the engine had to assume because the design does not say. */
  assumptions: string[];
  warnings: string[];
}
