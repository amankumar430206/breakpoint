/** Bottleneck and cascade detection from the day-by-day simulation output. */
import { buildGraph, topoOrder, type Graph } from '../flow';
import type { NodeSpec, EdgeSpec } from '../types';
import type {
  GrowthConfig,
  DayRecord,
  GrowthEvent,
  Issue,
  NodeDay,
  Resource,
  Severity,
} from './types';

let nextId = 0;

export function detectIssues(
  config: GrowthConfig,
  nodes: NodeSpec[],
  edges: EdgeSpec[],
  days: DayRecord[],
  _events: GrowthEvent[],
): Issue[] {
  nextId = 0;
  if (days.length === 0) return [];

  const g = buildGraph(nodes, edges);
  const topo = topoOrder(g);
  if (!topo) return [];

  const issues = new Map<string, Issue>();

  for (const d of days) {
    for (const [nodeId, nd] of Object.entries(d.nodes)) {
      const node = g.byId.get(nodeId);
      if (!node) continue;

      const resources = detectResources(nd, config);
      for (const { resource, severity, value, reason } of resources) {
        const key = `${nodeId}:${resource}`;
        const existing = issues.get(key);
        if (existing) {
          updateIssue(existing, d.day, severity, value);
        } else {
          issues.set(
            key,
            createIssue(nodeId, node.label ?? node.type, resource, severity, d.day, value, reason, g),
          );
        }
      }
    }
  }

  const list = [...issues.values()].sort((a, b) => {
    const sr = sevRank(b.severity) - sevRank(a.severity);
    return sr !== 0 ? sr : a.firstDay - b.firstDay;
  });

  for (const issue of list) {
    issue.cascade = findCascade(issue, list, g);
  }

  return list;
}

interface ResourceHit {
  resource: Resource;
  severity: Severity;
  value: number;
  reason: string;
}

function detectResources(nd: NodeDay, config: GrowthConfig): ResourceHit[] {
  const hits: ResourceHit[] = [];
  const t = config.thresholds;

  const checkBand = (
    resource: Resource,
    val: number | null,
    band: { warn: number; crit: number },
    unit: string,
  ) => {
    if (val === null) return;
    if (val >= band.crit) {
      hits.push({
        resource,
        severity: 'critical',
        value: val,
        reason: `${resource} at ${val.toFixed(1)}${unit} (critical threshold: ${band.crit}${unit})`,
      });
    } else if (val >= band.warn) {
      hits.push({
        resource,
        severity: 'warning',
        value: val,
        reason: `${resource} at ${val.toFixed(1)}${unit} (warning threshold: ${band.warn}${unit})`,
      });
    }
  };

  if (nd.utilization !== null) {
    checkBand('throughput', nd.utilization * 100, t.throughputPct, '%');
    if (nd.utilization >= 1) {
      hits.push({
        resource: 'throughput',
        severity: 'failed',
        value: nd.utilization * 100,
        reason: 'Node is at or beyond capacity (ρ ≥ 1).',
      });
    }
  }

  checkBand('cpu', nd.cpuPct, t.cpuPct, '%');
  checkBand('memory', nd.memoryPct, t.memoryPct, '%');
  checkBand('storage', nd.storagePct, t.storagePct, '%');
  checkBand('bandwidth', nd.bandwidthPct, t.bandwidthPct, '%');
  checkBand('connections', nd.connectionsPct, t.connectionsPct, '%');
  checkBand('cacheMemory', nd.cacheMemoryPct, t.cacheMemoryPct, '%');

  if (nd.storagePct !== null && nd.storagePct >= (t.storagePct as { emergency: number }).emergency) {
    hits.push({
      resource: 'storage',
      severity: 'failed',
      value: nd.storagePct,
      reason: `Storage at ${nd.storagePct.toFixed(1)}% — emergency threshold breached.`,
    });
  }

  if (nd.queueWaitSec !== null) {
    checkBand('backlog', nd.queueWaitSec, t.queueWaitSec, 's');
  }

  if (nd.errorRate * 100 >= t.errorPct.crit) {
    hits.push({
      resource: 'availability',
      severity: 'critical',
      value: nd.errorRate * 100,
      reason: `Error rate ${(nd.errorRate * 100).toFixed(1)}% exceeds critical threshold.`,
    });
  } else if (nd.errorRate * 100 >= t.errorPct.warn) {
    hits.push({
      resource: 'availability',
      severity: 'warning',
      value: nd.errorRate * 100,
      reason: `Error rate ${(nd.errorRate * 100).toFixed(1)}% exceeds warning threshold.`,
    });
  }

  return hits;
}

function createIssue(
  nodeId: string,
  label: string,
  resource: Resource,
  severity: Severity,
  day: number,
  value: number,
  reason: string,
  g: Graph,
): Issue {
  const upstream = collectUpstream(nodeId, g);
  const downstream = collectDownstream(nodeId, g);

  return {
    id: `issue-${++nextId}`,
    nodeId,
    label,
    resource,
    severity,
    firstWarningDay: severity === 'warning' ? day : null,
    firstCriticalDay: severity === 'critical' || severity === 'failed' ? day : null,
    firstFailedDay: severity === 'failed' ? day : null,
    firstDay: day,
    firstHour: 0,
    peakValue: value,
    peakDay: day,
    what: `${label} ${resource} issue`,
    why: reason,
    impact: { systemErrorRate: 0, p99: 0, rejectRate: 0, lost: 0 },
    upstream,
    downstream,
    cascade: [],
  };
}

function updateIssue(issue: Issue, day: number, severity: Severity, value: number) {
  if (sevRank(severity) > sevRank(issue.severity)) issue.severity = severity;
  if (severity === 'warning' && issue.firstWarningDay === null) issue.firstWarningDay = day;
  if ((severity === 'critical' || severity === 'failed') && issue.firstCriticalDay === null)
    issue.firstCriticalDay = day;
  if (severity === 'failed' && issue.firstFailedDay === null) issue.firstFailedDay = day;
  if (value > issue.peakValue) {
    issue.peakValue = value;
    issue.peakDay = day;
  }
}

function findCascade(issue: Issue, all: Issue[], g: Graph): string[] {
  const affected: string[] = [];
  const visited = new Set<string>();
  const queue = [issue.nodeId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const ins = g.inEdges.get(id) ?? [];
    for (const e of ins) {
      if (e.source !== issue.nodeId && !visited.has(e.source)) {
        const hasIssue = all.some(
          (i) => i.nodeId === e.source && i.resource === 'availability',
        );
        if (hasIssue) affected.push(e.source);
        queue.push(e.source);
      }
    }
  }
  return affected;
}

function collectUpstream(nodeId: string, g: Graph): string[] {
  const result: string[] = [];
  const visited = new Set<string>();
  const queue = [nodeId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const e of g.inEdges.get(id) ?? []) {
      if (!visited.has(e.source)) {
        result.push(e.source);
        queue.push(e.source);
      }
    }
  }
  return result;
}

function collectDownstream(nodeId: string, g: Graph): string[] {
  const result: string[] = [];
  const visited = new Set<string>();
  const queue = [nodeId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const e of g.outEdges.get(id) ?? []) {
      if (!visited.has(e.target)) {
        result.push(e.target);
        queue.push(e.target);
      }
    }
  }
  return result;
}

function sevRank(s: Severity): number {
  return { healthy: 0, warning: 1, critical: 2, failed: 3 }[s];
}
