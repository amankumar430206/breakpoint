/** Recommendation engine — given detected issues, produce actionable fixes. */
import { instanceParam } from './capacity';
import type { NodeSpec, EdgeSpec } from '../types';
import type {
  GrowthConfig,
  Issue,
  Recommendation,
  DesignChange,
} from './types';

let nextId = 0;

export function buildRecommendations(
  config: GrowthConfig,
  nodes: NodeSpec[],
  edges: EdgeSpec[],
  issues: Issue[],
): Recommendation[] {
  nextId = 0;
  const recs: Recommendation[] = [];

  for (const issue of issues) {
    const node = nodes.find((n) => n.id === issue.nodeId);
    if (!node) continue;

    const rec = recommendForIssue(issue, node, nodes, edges, config);
    if (rec) recs.push(rec);
  }

  return recs;
}

function recommendForIssue(
  issue: Issue,
  node: NodeSpec,
  nodes: NodeSpec[],
  _edges: EdgeSpec[],
  config: GrowthConfig,
): Recommendation | null {
  if (issue.resource === 'throughput' || issue.resource === 'cpu') {
    return scaleOutRec(issue, node);
  }

  if (issue.resource === 'storage') {
    return storageRec(issue, node, config);
  }

  if (issue.resource === 'connections') {
    return connectionRec(issue, node, nodes, _edges);
  }

  if (issue.resource === 'backlog') {
    return bufferRec(issue, node);
  }

  if (issue.resource === 'memory') {
    return scaleOutRec(issue, node);
  }

  if (issue.resource === 'cacheMemory') {
    return cacheRec(issue, node);
  }

  if (issue.resource === 'bandwidth') {
    return bandwidthRec(issue, node);
  }

  if (issue.resource === 'availability') {
    return availabilityRec(issue, node, nodes, _edges);
  }

  return null;
}

function scaleOutRec(issue: Issue, node: NodeSpec): Recommendation {
  const key = instanceParam(node.type);
  const current = key ? (typeof node.params[key] === 'number' ? (node.params[key] as number) : 1) : 1;
  const target = Math.ceil(current * Math.max(1.5, issue.peakValue / 70));

  const change: DesignChange | null = key
    ? {
        addNodes: [],
        addEdges: [],
        removeEdges: [],
        nodeParams: [{ id: node.id, patch: { [key]: target } }],
        edgeParams: [],
      }
    : null;

  return {
    id: `rec-${++nextId}`,
    issueId: issue.id,
    title: `Scale out ${issue.label}`,
    severity: issue.severity,
    nodeId: node.id,
    rootCause: issue.why,
    metrics: [`Peak utilisation: ${issue.peakValue.toFixed(0)}%`],
    action: key
      ? `Increase ${key} from ${current} to ${target}`
      : `Add more capacity to ${issue.label} (manual change needed)`,
    expected: `Reduces peak utilisation to ~${((issue.peakValue * current) / target).toFixed(0)}%`,
    tradeoffs: ['Higher infrastructure cost', 'More connections to downstream services'],
    costNote: key ? `${target - current} additional instances` : 'Manual change',
    confidence: key ? 'high' : 'medium',
    related: [],
    change,
    manual: key ? undefined : 'This component does not support horizontal scaling through a simple parameter change.',
  };
}

function storageRec(issue: Issue, node: NodeSpec, config: GrowthConfig): Recommendation {
  const hasRetention = config.data.retentionDays > 0;
  const action = hasRetention
    ? 'Increase storage capacity or reduce retention period'
    : 'Enable data retention or increase storage capacity';

  return {
    id: `rec-${++nextId}`,
    issueId: issue.id,
    title: `Expand storage for ${issue.label}`,
    severity: issue.severity,
    nodeId: node.id,
    rootCause: issue.why,
    metrics: [`Peak storage: ${issue.peakValue.toFixed(1)}%`],
    action,
    expected: 'Prevents storage exhaustion and write failures',
    tradeoffs: ['Higher storage costs', 'Longer backup/restore times'],
    costNote: 'Proportional to added capacity',
    confidence: 'high',
    related: [],
    change: {
      addNodes: [],
      addEdges: [],
      removeEdges: [],
      nodeParams: [
        {
          id: node.id,
          patch: {
            growth: {
              ...(typeof node.params.growth === 'object' ? node.params.growth : {}),
              storageGB: Math.ceil(
                ((typeof (node.params.growth as Record<string, unknown>)?.storageGB === 'number'
                  ? ((node.params.growth as Record<string, unknown>).storageGB as number)
                  : 500) *
                  issue.peakValue) /
                  60,
              ),
            },
          },
        },
      ],
      edgeParams: [],
    },
  };
}

function connectionRec(
  issue: Issue,
  node: NodeSpec,
  nodes: NodeSpec[],
  _edges: EdgeSpec[],
): Recommendation {
  const hasProxy = nodes.some((n) => n.type === 'dbProxy');

  return {
    id: `rec-${++nextId}`,
    issueId: issue.id,
    title: `Relieve connection pressure on ${issue.label}`,
    severity: issue.severity,
    nodeId: node.id,
    rootCause: issue.why,
    metrics: [`Peak connections: ${issue.peakValue.toFixed(0)}%`],
    action: hasProxy
      ? 'Increase max connections or add read replicas'
      : 'Add a connection pooler (dbProxy) in front of the database',
    expected: 'Reduces connection exhaustion risk',
    tradeoffs: hasProxy
      ? ['Higher memory usage per connection']
      : ['Adds another hop in the read/write path', 'Slight latency increase'],
    costNote: hasProxy ? 'Configuration change' : 'One additional component',
    confidence: 'high',
    related: [],
    change: null,
    manual: 'Review the connection pool sizing relative to the number of app server instances.',
  };
}

function bufferRec(issue: Issue, node: NodeSpec): Recommendation {
  return {
    id: `rec-${++nextId}`,
    issueId: issue.id,
    title: `Scale consumers for ${issue.label}`,
    severity: issue.severity,
    nodeId: node.id,
    rootCause: issue.why,
    metrics: [`Peak queue wait: ${issue.peakValue.toFixed(1)}s`],
    action: 'Add more consumer workers or increase their throughput',
    expected: 'Drains the backlog faster, reducing end-to-end latency',
    tradeoffs: ['Higher compute cost', 'May shift the bottleneck downstream'],
    costNote: 'Additional worker instances',
    confidence: 'medium',
    related: [],
    change: null,
    manual: 'Identify the worker nodes consuming from this queue and scale them out.',
  };
}

function cacheRec(issue: Issue, node: NodeSpec): Recommendation {
  const currentGB =
    typeof (node.params.growth as Record<string, unknown>)?.memoryGB === 'number'
      ? ((node.params.growth as Record<string, unknown>).memoryGB as number)
      : 4;
  const target = Math.ceil(currentGB * (issue.peakValue / 70));

  return {
    id: `rec-${++nextId}`,
    issueId: issue.id,
    title: `Increase cache memory for ${issue.label}`,
    severity: issue.severity,
    nodeId: node.id,
    rootCause: issue.why,
    metrics: [`Cache memory: ${issue.peakValue.toFixed(0)}%`],
    action: `Increase cache memory from ${currentGB} GB to ${target} GB`,
    expected: 'Maintains hit ratio as the working set grows',
    tradeoffs: ['Higher memory cost'],
    costNote: `${target - currentGB} GB additional memory`,
    confidence: 'high',
    related: [],
    change: {
      addNodes: [],
      addEdges: [],
      removeEdges: [],
      nodeParams: [
        {
          id: node.id,
          patch: {
            growth: {
              ...(typeof node.params.growth === 'object' ? node.params.growth : {}),
              memoryGB: target,
            },
          },
        },
      ],
      edgeParams: [],
    },
  };
}

function bandwidthRec(issue: Issue, node: NodeSpec): Recommendation {
  return {
    id: `rec-${++nextId}`,
    issueId: issue.id,
    title: `Increase network bandwidth for ${issue.label}`,
    severity: issue.severity,
    nodeId: node.id,
    rootCause: issue.why,
    metrics: [`Bandwidth: ${issue.peakValue.toFixed(0)}%`],
    action: 'Upgrade to a higher-bandwidth instance type or add instances behind a load balancer',
    expected: 'Prevents network saturation',
    tradeoffs: ['Higher instance cost'],
    costNote: 'Depends on instance type',
    confidence: 'medium',
    related: [],
    change: null,
    manual: 'Upgrade the instance type or add load balancing to distribute traffic.',
  };
}

function availabilityRec(
  issue: Issue,
  node: NodeSpec,
  _nodes: NodeSpec[],
  _edges: EdgeSpec[],
): Recommendation {
  const downstreamIssues = issue.downstream.length > 0;

  return {
    id: `rec-${++nextId}`,
    issueId: issue.id,
    title: `Improve availability of ${issue.label}`,
    severity: issue.severity,
    nodeId: node.id,
    rootCause: downstreamIssues
      ? `High error rate caused by failing dependencies: ${issue.downstream.join(', ')}`
      : issue.why,
    metrics: [`Error rate: ${issue.peakValue.toFixed(1)}%`],
    action: downstreamIssues
      ? 'Fix the failing downstream dependencies first, then add circuit breakers if needed'
      : 'Scale out or add redundancy to this component',
    expected: 'Reduces error rate below the warning threshold',
    tradeoffs: ['May require fixing multiple components in the dependency chain'],
    costNote: 'Varies by root cause',
    confidence: downstreamIssues ? 'medium' : 'low',
    related: issue.downstream,
    change: null,
    manual: 'Review the full dependency chain for this component.',
  };
}

/** Preview the effect of a DesignChange by patching the design. */
export function applyChange(
  nodes: NodeSpec[],
  edges: EdgeSpec[],
  change: DesignChange,
): { nodes: NodeSpec[]; edges: EdgeSpec[] } {
  const newNodes = structuredClone(nodes);
  let newEdges = structuredClone(edges);

  for (const add of change.addNodes) newNodes.push(add);
  for (const add of change.addEdges) newEdges.push(add);
  newEdges = newEdges.filter((e) => !change.removeEdges.includes(e.id));

  for (const { id, patch } of change.nodeParams) {
    const node = newNodes.find((n) => n.id === id);
    if (node) Object.assign(node.params, patch);
  }
  for (const { id, patch } of change.edgeParams) {
    const edge = newEdges.find((e) => e.id === id);
    if (edge) Object.assign(edge.params, patch);
  }

  return { nodes: newNodes, edges: newEdges };
}
