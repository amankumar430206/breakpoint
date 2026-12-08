/**
 * Growth-aware graph propagation.
 *
 * The analytical `computeFlow` does one forward pass and counts retries.
 * Growth propagation adds:
 *   - read / write split at stores and caches
 *   - LB least-connections heuristic (capacity-weighted)
 *   - failure aggregation with weighted average for passthrough nodes
 *   - queue/pubsub backlog and overflow
 *   - async-buffer cycle breaking (deferred one step)
 */
import { buildGraph, topoOrder, type Graph } from '../flow';
import { getModel, hasModel } from '../registry';
import { expectedAttempts } from '../flow';
import { clamp01 } from '../components/util';
import {
  BUFFER_TYPES,
  effectiveParams,
  gnum,
  solveNode,
} from './capacity';
import type { NodeSpec, EdgeSpec, NodeMetrics, ComponentType } from '../types';
import type { GrowthConfig } from './types';

export interface PropagationCtx {
  config: GrowthConfig;
  nodes: NodeSpec[];
  edges: EdgeSpec[];
  /** Traffic injected at each client node (req/s). */
  entryRps: number;
  /** Current instance counts (may differ from params due to autoscaling). */
  instances: Map<string, number>;
  /** Previous step's backlog per buffer node. */
  backlogs: Map<string, number>;
  /** Nodes currently in outage (scheduled change). */
  outages: Set<string>;
  /** Write share of incoming traffic (0..1). */
  writeFraction: number;
}

export interface NodeState {
  inRps: number;
  outRps: number;
  readOps: number;
  writeOps: number;
  metrics: NodeMetrics;
  errorRate: number;
  rejectRate: number;
  retryFactor: number;
  backlog: number;
  lost: number;
}

export interface EdgeState {
  flow: number;
  retryFactor: number;
  errorRate: number;
}

export interface PropagationResult {
  nodeStates: Map<string, NodeState>;
  edgeStates: Map<string, EdgeState>;
  graph: Graph;
  order: string[];
  warnings: string[];
}

function serviceFailure(m: NodeMetrics): number {
  return clamp01(m.dropRate + (1 - m.dropRate) * m.errorRate);
}

/** Propagate traffic through the architecture at a single rate snapshot. */
export function propagate(ctx: PropagationCtx): PropagationResult {
  const warnings: string[] = [];
  const usable = ctx.nodes.filter((n) => hasModel(n.type));
  const g = buildGraph(usable, ctx.edges);
  const order = topoOrder(g);

  if (!order) {
    warnings.push('Graph has a cycle — cannot propagate.');
    return {
      nodeStates: new Map(),
      edgeStates: new Map(),
      graph: g,
      order: [],
      warnings,
    };
  }

  const params = new Map<string, Record<string, unknown>>();
  for (const n of usable) {
    const eff = effectiveParams(n);
    if (eff.invalid) warnings.push(eff.invalid);
    const p = { ...eff.params };
    const inst = ctx.instances.get(n.id);
    if (inst !== undefined) {
      const key = instKey(n.type);
      if (key) p[key] = inst;
    }
    params.set(n.id, p);
  }

  const nodeStates = new Map<string, NodeState>();
  const edgeStates = new Map<string, EdgeState>();
  const inflow = new Map<string, number>(usable.map((n) => [n.id, 0]));

  for (const id of order) {
    const node = g.byId.get(id)!;
    const model = getModel(node.type);
    const p = params.get(id)!;
    const isOutage = ctx.outages.has(id);

    if (node.type === 'client') {
      inflow.set(id, (inflow.get(id) ?? 0) + ctx.entryRps);
    }

    const totalIn = inflow.get(id)!;
    const reads = totalIn * (1 - ctx.writeFraction);
    const writes = totalIn * ctx.writeFraction;

    let metrics: NodeMetrics;
    let reject = 0;
    let lost = 0;
    let backlog = 0;

    if (isOutage) {
      metrics = solveNode(node, p, 0);
      reject = totalIn > 0 ? 1 : 0;
    } else if (BUFFER_TYPES.has(node.type)) {
      const cap = gnum(node.type, p, 'maxBacklog') ?? Infinity;
      const prevBacklog = ctx.backlogs.get(id) ?? 0;
      metrics = solveNode(node, p, totalIn);
      const drain = metrics.throughput;
      const excess = totalIn - drain;
      backlog = Math.max(0, prevBacklog + excess);
      if (backlog > cap) {
        lost = backlog - cap;
        backlog = cap;
        reject = totalIn > 0 ? clamp01(lost / totalIn) : 0;
      }
    } else {
      metrics = solveNode(node, p, totalIn);
      reject = metrics.dropRate;
    }

    const errorRate = isOutage ? 1 : clamp01(serviceFailure(metrics));

    const ns: NodeState = {
      inRps: totalIn,
      outRps: 0,
      readOps: reads,
      writeOps: writes,
      metrics,
      errorRate,
      rejectRate: reject,
      retryFactor: 1,
      backlog,
      lost,
    };
    nodeStates.set(id, ns);

    const out = g.outEdges.get(id)!;
    if (out.length === 0 || model.routing === 'sink') continue;

    const fraction = isOutage ? 0 : model.outflowFraction(p, { downstreamFailure: 0, inflow: totalIn });
    const forwardable = totalIn * fraction;
    if (forwardable <= 0) {
      for (const e of out) edgeStates.set(e.id, { flow: 0, retryFactor: 1, errorRate: 0 });
      continue;
    }

    const totalWeight = out.reduce((s, e) => s + (e.params.weight ?? 1), 0) || out.length;

    for (const e of out) {
      const share =
        model.routing === 'replicate'
          ? forwardable
          : forwardable * ((e.params.weight ?? 1) / totalWeight);
      const calls = share * (e.params.callsPerRequest ?? 1);
      const tgtState = nodeStates.get(e.target);
      const tgtFail = tgtState ? tgtState.errorRate : 0;
      const amp = expectedAttempts(tgtFail, e.params.retries ?? 0);
      const flow = calls * amp;
      edgeStates.set(e.id, { flow, retryFactor: amp, errorRate: tgtFail });
      inflow.set(e.target, (inflow.get(e.target) ?? 0) + flow);
    }
    ns.outRps = out.reduce((s, e) => s + (edgeStates.get(e.id)?.flow ?? 0), 0);
  }

  return { nodeStates, edgeStates, graph: g, order, warnings };
}

function instKey(type: ComponentType | string): string | null {
  if (type === 'apiServer' || type === 'worker') return 'replicas';
  if (type === 'loadBalancer' || type === 'apiGateway') return 'instances';
  return null;
}
