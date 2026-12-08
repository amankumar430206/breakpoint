/**
 * Single time-step of the growth simulation.
 *
 * A "step" is one Segment of one day: a contiguous period with a single
 * traffic rate. The step computes propagation, updates mutable state
 * (instances, storage, backlogs, connections) and returns the peak metrics
 * for each node.
 */
import { getModel, hasModel } from '../registry';
import {
  BUFFER_TYPES,
  STORE_TYPES,
  effectiveParams,
  gnum,
  gbool,
  instancesOf,
  computeShares,
} from './capacity';
import { propagate, type PropagationCtx, type NodeState } from './graph';
import type { NodeSpec, EdgeSpec, NodeMetrics } from '../types';
import type {
  GrowthConfig,
  GrowthEvent,
  NodeDay,
  EdgeDay,
  Severity,
  Thresholds,
  Band,
} from './types';

export interface SimState {
  day: number;
  instances: Map<string, number>;
  backlogs: Map<string, number>;
  storageGB: Map<string, number>;
  archiveGB: Map<string, number>;
  outages: Set<string>;
  autoscaleCooldown: Map<string, number>;
  autoscaleQueuedInstances: Map<string, { readyDay: number; count: number }[]>;
  storageFull: Set<string>;
}

export function initialState(
  nodes: NodeSpec[],
  _config: GrowthConfig,
): SimState {
  const state: SimState = {
    day: 0,
    instances: new Map(),
    backlogs: new Map(),
    storageGB: new Map(),
    archiveGB: new Map(),
    outages: new Set(),
    autoscaleCooldown: new Map(),
    autoscaleQueuedInstances: new Map(),
    storageFull: new Set(),
  };
  for (const n of nodes) {
    if (!hasModel(n.type)) continue;
    state.instances.set(n.id, instancesOf(n.type, n.params));
    state.backlogs.set(n.id, 0);
    const initGB = gnum(n.type, n.params, 'initialDataGB');
    state.storageGB.set(n.id, initGB ?? 0);
    state.archiveGB.set(n.id, 0);
  }
  return state;
}

export interface StepInput {
  config: GrowthConfig;
  nodes: NodeSpec[];
  edges: EdgeSpec[];
  state: SimState;
  day: number;
  users: number;
  activeUsers: number;
  avgRps: number;
  segmentWeight: number;
  segmentPresence: number;
  segmentDurationSec: number;
  writeFraction: number;
}

export interface StepOutput {
  nodeDay: Map<string, NodeDay>;
  edgeDay: Map<string, EdgeDay>;
  events: GrowthEvent[];
  peakRps: number;
  servedPeakRps: number;
  failedRequests: number;
}

export function runStep(input: StepInput): StepOutput {
  const {
    config,
    nodes,
    edges,
    state,
    day,
    avgRps,
    segmentWeight,
    segmentPresence,
    segmentDurationSec,
    writeFraction,
  } = input;

  const events: GrowthEvent[] = [];
  const peakRps = avgRps * segmentWeight;

  applyScheduledChanges(config, state, day, nodes, events);
  deliverQueuedInstances(state, day, events);

  const propCtx: PropagationCtx = {
    config,
    nodes,
    edges,
    entryRps: peakRps,
    instances: state.instances,
    backlogs: state.backlogs,
    outages: state.outages,
    writeFraction,
  };
  const prop = propagate(propCtx);

  const nodeDay = new Map<string, NodeDay>();
  const edgeDay = new Map<string, EdgeDay>();

  let totalServed = 0;
  let totalFailed = 0;

  for (const [id, ns] of prop.nodeStates) {
    const node = prop.graph.byId.get(id)!;
    const params = effectiveParams(node).params;
    const inst = state.instances.get(id) ?? 1;

    const nd = buildNodeDay(node, params, ns, inst, state, config, segmentPresence);
    nodeDay.set(id, nd);

    if (node.type === 'client') {
      const served = peakRps * (1 - ns.errorRate);
      totalServed += served;
      totalFailed += peakRps * ns.errorRate;
    }

    const sev = nd.status;
    if (sev === 'warning' || sev === 'critical' || sev === 'failed') {
      const resource = dominantResource(nd, config.thresholds);
      events.push({
        day,
        hour: 0,
        nodeId: id,
        resource,
        severity: sev,
        message: `${node.label ?? node.type}: ${resource} reached ${sev}`,
      });
    }

    if (BUFFER_TYPES.has(node.type)) {
      state.backlogs.set(id, ns.backlog);
    }

    tryAutoscale(node, params, nd, state, day, config, events);
    updateStorage(node, params, nd, state, day, config, segmentDurationSec, events);
  }

  for (const [id, es] of prop.edgeStates) {
    edgeDay.set(id, { flow: es.flow, retryFactor: es.retryFactor, errorRate: es.errorRate });
  }

  return {
    nodeDay,
    edgeDay,
    events,
    peakRps,
    servedPeakRps: totalServed,
    failedRequests: totalFailed * segmentDurationSec,
  };
}

function buildNodeDay(
  node: NodeSpec,
  params: Record<string, unknown>,
  ns: NodeState,
  instances: number,
  state: SimState,
  config: GrowthConfig,
  presence: number,
): NodeDay {
  const m = ns.metrics;
  const type = node.type;
  const shares = computeShares(type as never, params, m.rho);
  const storageGB = state.storageGB.get(node.id) ?? null;
  const archiveGB = state.archiveGB.get(node.id) ?? null;
  const storCap = gnum(type, params, 'storageGB');
  const storagePct = storageGB !== null && storCap ? (storageGB / storCap) * 100 : null;
  const bwMbps = gnum(type, params, 'bandwidthMbps');
  const usedBwMbps =
    ns.inRps * ((config.activity.requestKB + config.activity.responseKB) / 125);
  const bandwidthPct = bwMbps ? (usedBwMbps / bwMbps) * 100 : null;
  const maxConn = gnum(type, params, 'maxConnections');
  const connDemand = estimateConnections(node, params, ns, presence, instances);
  const connectionsPct = maxConn && connDemand !== null ? (connDemand / (maxConn * instances)) * 100 : null;

  const cacheMemGB = gnum(type, params, 'memoryGB');
  let cacheMemoryPct: number | null = null;
  if (type === 'cache' && cacheMemGB) {
    const keyKB = gnum(type, params, 'keyKBPerActiveUser') ?? 50;
    const workingSetGB = (config.activity.dauPct / 100) * config.users.initial * keyKB / 1e6;
    cacheMemoryPct = Math.min(100, (workingSetGB / cacheMemGB) * 100);
  }

  const severity = nodeSeverity(
    m,
    shares,
    storagePct,
    bandwidthPct,
    connectionsPct,
    cacheMemoryPct,
    ns,
    config.thresholds,
  );

  const timeout = config.requestTimeoutSec;
  const latMean = Math.min(m.latency.mean, timeout);
  const latP95 = Math.min(m.latency.p95, timeout);
  const latP99 = Math.min(m.latency.p99, timeout);

  return {
    inRps: ns.inRps,
    outRps: ns.outRps,
    readOps: ns.readOps,
    writeOps: ns.writeOps,
    utilization: m.rho > 0 ? m.rho : null,
    cpuPct: shares?.cpu !== undefined ? shares.cpu * 100 : null,
    memoryPct: shares?.memory !== undefined && shares.memory !== null ? shares.memory * 100 : null,
    connections: connDemand,
    connectionsPct,
    bandwidthPct,
    storageGB: storageGB !== null ? storageGB : null,
    storagePct,
    archiveGB: archiveGB !== null ? archiveGB : null,
    cacheMemoryPct,
    hitRatio: type === 'cache' || type === 'cdn' ? 1 - getModel(type).outflowFraction(params) : null,
    backlog: ns.backlog > 0 ? ns.backlog : null,
    queueWaitSec: BUFFER_TYPES.has(type) ? m.latency.mean : null,
    lost: ns.lost,
    instances,
    latencyMean: latMean,
    latencyP95: latP95,
    latencyP99: latP99,
    errorRate: ns.errorRate,
    rejectRate: ns.rejectRate,
    retryFactor: ns.retryFactor,
    status: severity,
  };
}

function estimateConnections(
  node: NodeSpec,
  _params: Record<string, unknown>,
  ns: NodeState,
  presence: number,
  _instances: number,
): number | null {
  if (node.type === 'loadBalancer' || node.type === 'apiGateway') {
    return ns.inRps * presence * 0.1;
  }
  return null;
}

function nodeSeverity(
  m: Pick<NodeMetrics, 'rho'>,
  shares: { cpu: number; memory: number | null } | null,
  storagePct: number | null,
  bandwidthPct: number | null,
  connectionsPct: number | null,
  cacheMemoryPct: number | null,
  ns: NodeState,
  t: Thresholds,
): Severity {
  let sev: Severity = 'healthy';
  const up = (s: Severity) => {
    const rank = { healthy: 0, warning: 1, critical: 2, failed: 3 };
    if (rank[s] > rank[sev]) sev = s;
  };
  const check = (val: number | null | undefined, band: Band) => {
    if (val === null || val === undefined) return;
    if (val >= band.crit) up('critical');
    else if (val >= band.warn) up('warning');
  };

  if (m.rho >= 1) up('failed');
  else if (m.rho >= 0.95) up('critical');
  else if (m.rho >= 0.75) up('warning');

  check(shares?.cpu !== undefined ? shares.cpu * 100 : null, t.cpuPct);
  check(shares?.memory !== undefined && shares.memory !== null ? shares.memory * 100 : null, t.memoryPct);
  check(storagePct, t.storagePct);
  check(bandwidthPct, t.bandwidthPct);
  check(connectionsPct, t.connectionsPct);
  check(cacheMemoryPct, t.cacheMemoryPct);
  check(ns.errorRate * 100, t.errorPct);

  if (storagePct !== null && storagePct >= (t.storagePct as { emergency: number }).emergency) up('failed');

  if (ns.rejectRate > 0.5) up('failed');
  else if (ns.rejectRate > 0.1) up('critical');

  return sev;
}

function dominantResource(nd: NodeDay, t: Thresholds): import('./types').Resource {
  type R = import('./types').Resource;
  const checks: [R, number | null, Band][] = [
    ['cpu', nd.cpuPct, t.cpuPct],
    ['memory', nd.memoryPct, t.memoryPct],
    ['storage', nd.storagePct, t.storagePct],
    ['bandwidth', nd.bandwidthPct, t.bandwidthPct],
    ['connections', nd.connectionsPct, t.connectionsPct],
    ['cacheMemory', nd.cacheMemoryPct, t.cacheMemoryPct],
    ['throughput', nd.utilization !== null ? nd.utilization * 100 : null, t.throughputPct],
  ];
  let best: R = 'throughput';
  let bestExcess = -Infinity;
  for (const [r, val, band] of checks) {
    if (val === null) continue;
    const excess = val - band.warn;
    if (excess > bestExcess) {
      bestExcess = excess;
      best = r;
    }
  }
  if (nd.backlog !== null && nd.backlog > 0) best = 'backlog';
  return best;
}

function tryAutoscale(
  node: NodeSpec,
  params: Record<string, unknown>,
  nd: NodeDay,
  state: SimState,
  day: number,
  _config: GrowthConfig,
  events: GrowthEvent[],
) {
  const type = node.type;
  if (type !== 'apiServer' && type !== 'worker') return;
  const autoscale = type === 'apiServer'
    ? (params.autoscale === true)
    : gbool(type, params, 'autoscale');
  if (!autoscale) return;

  const targetUtil = (gnum(type, params, 'targetUtilPct') ?? 70) / 100;
  const maxInst = gnum(type, params, 'maxInstances') ?? 100;
  const minInst = gnum(type, params, 'minInstances') ?? 1;
  const cooldown = (gnum(type, params, 'cooldownSec') ?? 300) / 86400;
  const startup = (gnum(type, params, 'startupSec') ?? 120) / 86400;

  const lastScale = state.autoscaleCooldown.get(node.id) ?? 0;
  if (day - lastScale < cooldown) return;

  const current = state.instances.get(node.id) ?? 1;
  const util = nd.utilization ?? 0;

  if (util <= 0) return;
  const desired = Math.ceil(current * (util / targetUtil));
  const clamped = Math.min(maxInst, Math.max(minInst, desired));

  if (clamped <= current) return;
  const toAdd = clamped - current;

  const failPct = gnum(type, params, 'startupFailurePct') ?? 0;
  const succeed = Math.max(1, Math.round(toAdd * (1 - failPct / 100)));

  const queue = state.autoscaleQueuedInstances.get(node.id) ?? [];
  queue.push({ readyDay: day + startup, count: succeed });
  state.autoscaleQueuedInstances.set(node.id, queue);
  state.autoscaleCooldown.set(node.id, day);

  events.push({
    day,
    hour: 0,
    nodeId: node.id,
    resource: 'scaling',
    severity: 'info',
    message: `${node.label ?? type}: scaling from ${current} to ${current + succeed} instances (ready day ${Math.ceil(day + startup)})`,
  });
}

function deliverQueuedInstances(state: SimState, day: number, events: GrowthEvent[]) {
  for (const [id, queue] of state.autoscaleQueuedInstances) {
    const ready = queue.filter((q) => day >= q.readyDay);
    if (ready.length === 0) continue;
    const added = ready.reduce((s, q) => s + q.count, 0);
    state.instances.set(id, (state.instances.get(id) ?? 1) + added);
    state.autoscaleQueuedInstances.set(
      id,
      queue.filter((q) => day < q.readyDay),
    );
    events.push({
      day,
      hour: 0,
      nodeId: id,
      resource: 'scaling',
      severity: 'recovery',
      message: `+${added} instances now serving`,
    });
  }
}

function updateStorage(
  node: NodeSpec,
  params: Record<string, unknown>,
  nd: NodeDay,
  state: SimState,
  day: number,
  config: GrowthConfig,
  segDuration: number,
  events: GrowthEvent[],
) {
  if (!STORE_TYPES.has(node.type)) return;

  const recordKB = gnum(node.type, params, 'recordKB') ?? config.data.recordKB;
  const indexOH = (gnum(node.type, params, 'indexOverheadPct') ?? config.data.indexOverheadPct) / 100;
  const compression = gnum(node.type, params, 'compressionRatio') ?? 1;
  const deletePct = (gnum(node.type, params, 'deletePct') ?? config.data.deletePct) / 100;
  const retDays = gnum(node.type, params, 'retentionDays') ?? config.data.retentionDays;
  const archDays = gnum(node.type, params, 'archiveAfterDays') ?? config.data.archiveAfterDays;

  const writesPerDay = nd.writeOps * segDuration;
  const rawGB = (writesPerDay * recordKB * (1 + indexOH)) / (1e6 * compression);
  const netGB = rawGB * (1 - deletePct);

  let cur = state.storageGB.get(node.id) ?? 0;
  cur += netGB;

  if (retDays > 0 && day > retDays) {
    cur = Math.max(0, cur - netGB);
  }
  if (archDays > 0 && day > archDays) {
    const archived = netGB * 0.8;
    cur = Math.max(0, cur - archived);
    state.archiveGB.set(node.id, (state.archiveGB.get(node.id) ?? 0) + archived);
  }

  state.storageGB.set(node.id, cur);

  const capGB = gnum(node.type, params, 'storageGB') ?? 0;
  if (capGB > 0 && cur >= capGB && !state.storageFull.has(node.id)) {
    state.storageFull.add(node.id);
    events.push({
      day,
      hour: 0,
      nodeId: node.id,
      resource: 'storage',
      severity: 'failed',
      message: `${node.label ?? node.type}: storage full at ${cur.toFixed(1)} GB`,
    });
  }
}

function applyScheduledChanges(
  config: GrowthConfig,
  state: SimState,
  day: number,
  nodes: NodeSpec[],
  events: GrowthEvent[],
) {
  for (const c of config.changes) {
    if (c.kind === 'outage') {
      if (day >= c.day && day < c.day + c.durationDays) {
        state.outages.add(c.nodeId);
      } else {
        state.outages.delete(c.nodeId);
      }
    }
    if (c.kind === 'set' && day === c.day) {
      const node = nodes.find((n) => n.id === c.nodeId);
      if (node) {
        node.params[c.field] = c.value;
        events.push({
          day,
          hour: 0,
          nodeId: c.nodeId,
          resource: 'change',
          severity: 'info',
          message: `Applied change: ${c.field} = ${c.value}`,
        });
      }
    }
  }
}
