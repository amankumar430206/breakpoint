/**
 * Main growth simulation orchestrator.
 *
 * `runGrowth` drives the day loop, calling `runStep` for each rate segment,
 * aggregating into DayRecords, then delegates to `detectIssues` and
 * `recommend` for the analysis layer.
 */
import { hasModel } from '../registry';
import {
  userSeries,
  activeUsers,
  requestsPerActiveUser,
  dayMultipliers,
  dailySegments,
  hourlySegments,
  hasSpike,
} from './traffic';
import { initialState, runStep } from './step';
import { detectIssues } from './detect';
import { buildRecommendations } from './recommend';
import type { NodeSpec, EdgeSpec } from '../types';
import type {
  GrowthConfig,
  GrowthResult,
  DayRecord,
  NodeDay,
  EdgeDay,
  GrowthEvent,
  Verdict,
  Summary,
} from './types';

export interface GrowthSimInput {
  config: GrowthConfig;
  nodes: NodeSpec[];
  edges: EdgeSpec[];
  signal?: { aborted: boolean };
}

export function runGrowth(input: GrowthSimInput): GrowthResult {
  const { config, nodes: rawNodes, edges, signal } = input;

  const nodes = rawNodes.filter((n) => hasModel(n.type));
  const warnings: string[] = [];
  const assumptions: string[] = [];
  const allEvents: GrowthEvent[] = [];

  if (nodes.length === 0) {
    return emptyResult(config, warnings);
  }

  const clients = nodes.filter((n) => n.type === 'client');
  if (clients.length === 0) {
    assumptions.push('No client node found — first node treated as entry point.');
  }

  const users = userSeries(config);
  const dayMult = dayMultipliers(config);
  const writeFraction = config.activity.writePct / 100;

  const state = initialState(nodes, config);
  const days: DayRecord[] = [];

  for (let dayIdx = 0; dayIdx < config.durationDays; dayIdx++) {
    if (signal?.aborted) break;

    const day = dayIdx + 1;
    state.day = day;
    const u = users[dayIdx];
    const au = activeUsers(config, u);
    const dailyRequests = au * requestsPerActiveUser(config) * dayMult[dayIdx];
    const avgRps = dailyRequests / 86400;

    const useHourly =
      config.granularity === 'hourly' ||
      (config.granularity === 'adaptive' && hasSpike(config, day));

    const segments = useHourly ? hourlySegments(config, day) : dailySegments(config, day);

    const peakNodeDays = new Map<string, NodeDay>();
    const peakEdgeDays = new Map<string, EdgeDay>();
    let peakRps = 0;
    let servedPeakRps = 0;
    let totalFailed = 0;

    for (const seg of segments) {
      const step = runStep({
        config,
        nodes,
        edges,
        state,
        day,
        users: u,
        activeUsers: au,
        avgRps,
        segmentWeight: seg.weight,
        segmentPresence: seg.presence,
        segmentDurationSec: seg.duration,
        writeFraction,
      });

      allEvents.push(...step.events);
      totalFailed += step.failedRequests;

      if (step.peakRps > peakRps) {
        peakRps = step.peakRps;
        servedPeakRps = step.servedPeakRps;
      }

      for (const [id, nd] of step.nodeDay) {
        const prev = peakNodeDays.get(id);
        if (!prev || nd.inRps > prev.inRps) {
          peakNodeDays.set(id, nd);
        }
      }
      for (const [id, ed] of step.edgeDay) {
        const prev = peakEdgeDays.get(id);
        if (!prev || ed.flow > prev.flow) {
          peakEdgeDays.set(id, ed);
        }
      }
    }

    const nodesObj: Record<string, NodeDay> = {};
    for (const [k, v] of peakNodeDays) nodesObj[k] = v;
    const edgesObj: Record<string, EdgeDay> = {};
    for (const [k, v] of peakEdgeDays) edgesObj[k] = v;

    const maxUtil = Math.max(
      0,
      ...Array.from(peakNodeDays.values()).map((nd) => nd.utilization ?? 0),
    );
    const totalStorage = Array.from(state.storageGB.values()).reduce((s, v) => s + v, 0);
    const totalBacklog = Array.from(state.backlogs.values()).reduce((s, v) => s + v, 0);
    const totalInstances = Array.from(state.instances.values()).reduce((s, v) => s + v, 0);

    const errorRate = dailyRequests > 0 ? totalFailed / dailyRequests : 0;
    const latencies = Array.from(peakNodeDays.values()).filter((nd) => nd.inRps > 0);
    const avgLat =
      latencies.length > 0
        ? latencies.reduce((s, nd) => s + nd.latencyMean * nd.inRps, 0) /
          latencies.reduce((s, nd) => s + nd.inRps, 0)
        : 0;
    const p95 = Math.max(0, ...latencies.map((nd) => nd.latencyP95));
    const p99 = Math.max(0, ...latencies.map((nd) => nd.latencyP99));

    days.push({
      day,
      granularity: useHourly ? 'hourly' : 'daily',
      users: u,
      activeUsers: au,
      requests: dailyRequests,
      avgRps,
      peakRps,
      servedPeakRps,
      failedRequests: totalFailed,
      errorRate,
      latencyMean: avgLat,
      latencyP95: p95,
      latencyP99: p99,
      maxUtilization: maxUtil,
      supportedRps: null,
      storageGB: totalStorage,
      backlog: totalBacklog,
      instances: totalInstances,
      cost: null,
      nodes: nodesObj,
      edges: edgesObj,
    });
  }

  const issues = detectIssues(config, nodes, edges, days, allEvents);
  const recommendations = buildRecommendations(config, nodes, edges, issues);
  const verdict = computeVerdict(config, days, allEvents);
  const summary = computeSummary(days, allEvents);

  return {
    config,
    days,
    events: allEvents,
    issues,
    recommendations,
    verdict,
    summary,
    assumptions,
    warnings,
  };
}

function computeVerdict(
  config: GrowthConfig,
  days: DayRecord[],
  _events: GrowthEvent[],
): Verdict {
  let breakDay: number | null = null;
  let breakNodeId: string | null = null;

  for (const d of days) {
    if (d.errorRate * 100 > config.thresholds.errorPct.crit) {
      breakDay = d.day;
      const worst = Object.entries(d.nodes).sort(
        (a, b) => b[1].errorRate - a[1].errorRate,
      )[0];
      breakNodeId = worst?.[0] ?? null;
      break;
    }
    for (const [id, nd] of Object.entries(d.nodes)) {
      if (nd.status === 'failed') {
        breakDay = d.day;
        breakNodeId = id;
        break;
      }
    }
    if (breakDay) break;
  }

  const survives = breakDay === null;
  const headline = survives
    ? `Architecture holds for ${config.durationDays} days.`
    : `First failure on day ${breakDay}.`;

  return { survives, headline, breakDay, breakNodeId };
}

function computeSummary(days: DayRecord[], events: GrowthEvent[]): Summary {
  if (days.length === 0) {
    return {
      totalRequests: 0,
      failedRequests: 0,
      peakRps: 0,
      supportedRpsFinal: null,
      meanLatency: 0,
      peakP99: 0,
      maxErrorRate: 0,
      errorRate: 0,
      maxStoragePct: null,
      finalStorageGB: 0,
      maxBacklog: 0,
      lostMessages: 0,
      failureEvents: 0,
      bottlenecks: 0,
      peakInstances: 0,
      totalCost: null,
    };
  }

  const totalReqs = days.reduce((s, d) => s + d.requests, 0);
  const failedReqs = days.reduce((s, d) => s + d.failedRequests, 0);
  const failureEvents = events.filter((e) => e.severity === 'critical' || e.severity === 'failed').length;

  const storagePcts = days.flatMap((d) =>
    Object.values(d.nodes)
      .map((nd) => nd.storagePct)
      .filter((v): v is number => v !== null),
  );

  return {
    totalRequests: totalReqs,
    failedRequests: failedReqs,
    peakRps: Math.max(0, ...days.map((d) => d.peakRps)),
    supportedRpsFinal: days[days.length - 1].supportedRps,
    meanLatency:
      totalReqs > 0
        ? days.reduce((s, d) => s + d.latencyMean * d.requests, 0) / totalReqs
        : 0,
    peakP99: Math.max(0, ...days.map((d) => d.latencyP99)),
    maxErrorRate: Math.max(0, ...days.map((d) => d.errorRate)),
    errorRate: totalReqs > 0 ? failedReqs / totalReqs : 0,
    maxStoragePct: storagePcts.length > 0 ? Math.max(...storagePcts) : null,
    finalStorageGB: days[days.length - 1].storageGB,
    maxBacklog: Math.max(0, ...days.map((d) => d.backlog)),
    lostMessages: days.reduce(
      (s, d) => s + Object.values(d.nodes).reduce((n, nd) => n + nd.lost, 0),
      0,
    ),
    failureEvents,
    bottlenecks: 0,
    peakInstances: Math.max(0, ...days.map((d) => d.instances)),
    totalCost: null,
  };
}

function emptyResult(config: GrowthConfig, warnings: string[]): GrowthResult {
  return {
    config,
    days: [],
    events: [],
    issues: [],
    recommendations: [],
    verdict: { survives: true, headline: 'No components to simulate.', breakDay: null, breakNodeId: null },
    summary: {
      totalRequests: 0,
      failedRequests: 0,
      peakRps: 0,
      supportedRpsFinal: null,
      meanLatency: 0,
      peakP99: 0,
      maxErrorRate: 0,
      errorRate: 0,
      maxStoragePct: null,
      finalStorageGB: 0,
      maxBacklog: 0,
      lostMessages: 0,
      failureEvents: 0,
      bottlenecks: 0,
      peakInstances: 0,
      totalCost: null,
    },
    assumptions: [],
    warnings,
  };
}
