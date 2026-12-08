/**
 * Growth-only component settings (storage, connections, autoscaling delays …).
 * They live in `node.params.growth`, so they travel with the design through
 * autosave, share links and export, and component models never see them (their
 * Zod schemas strip unknown keys). Only the fields relevant to a type are
 * exposed.
 */
import { getModel } from '../registry';
import { idleMetrics } from '../components/types';
import { deriveConcurrency } from '../components/apiServer';
import type { NodeMetrics, NodeSpec, ComponentType } from '../types';

export interface CapacityField {
  key: string;
  label: string;
  doc: string;
  /** `undefined` default = unset (no limit / not costed / inherit). */
  def?: number | string | boolean;
  kind: 'number' | 'boolean' | 'enum';
  options?: string[];
  min?: number;
  max?: number;
  /** Only meaningful while this boolean field (or param) is on. */
  when?: (params: Record<string, unknown>, growth: Record<string, unknown>) => boolean;
}

const n = (
  key: string,
  label: string,
  doc: string,
  def?: number,
  min = 0,
  max = 1e12,
): CapacityField => ({ key, label, doc, def, kind: 'number', min, max });

export const STORE_TYPES: ReadonlySet<string> = new Set([
  'sqlDatabase',
  'searchIndex',
  'analyticsDb',
  'vectorDb',
  'objectStore',
]);
export const BUFFER_TYPES: ReadonlySet<string> = new Set(['queue', 'pubsubTopic']);
/** Types whose instances hold their own database connections. */
export const CONNECTING_TYPES: ReadonlySet<string> = new Set(['apiServer', 'worker']);
export const FRONT_DOOR_TYPES: ReadonlySet<string> = new Set(['loadBalancer', 'apiGateway']);

const COMMON: CapacityField[] = [
  n('bandwidthMbps', 'Network bandwidth (Mbps)', 'Ceiling for request + response bytes. Unset = not modelled.', undefined, 1),
  n('costPerInstanceMonth', 'Cost per instance / month', 'Your figure, any currency. Unset = cost shown as N/A.'),
];

const AUTOSCALE_TIMING: CapacityField[] = [
  n('minInstances', 'Minimum instances', 'Autoscaler floor.', 1, 1, 500),
  n('startupSec', 'Instance startup (s)', 'Time from the scale-up decision to serving traffic.', 120, 1, 86_400),
  n('cooldownSec', 'Scaling cooldown (s)', 'Minimum gap between scale-up decisions.', 300, 0, 86_400),
  n('scaleDownDelaySec', 'Scale-down delay (s)', 'How long load must stay low before instances are removed.', 900, 0, 86_400),
  n('startupFailurePct', 'Startup failure (%)', 'Chance a launch fails and must be retried.', 0, 0, 100),
];

const STORAGE: CapacityField[] = [
  n('storageGB', 'Storage capacity (GB)', 'Per instance (per shard when sharded). 0 = unlimited.', 500),
  n('initialDataGB', 'Data stored today (GB)', 'Starting size, all shards together.', 20),
  n('recordKB', 'Average record (KB)', 'Unset = the simulation default.'),
  n('indexOverheadPct', 'Index overhead (%)', 'Unset = the simulation default.'),
  n('kbPerActiveUserDay', 'Extra KB / active user / day', 'Data not tied to request writes (uploads, logs).', 0),
  n('deletePct', 'Later deleted (%)', 'Share of new data removed again. Unset = default.', undefined, 0, 100),
  n('retentionDays', 'Retention (days)', '0 = keep forever. Unset = default.', undefined, 0, 36_500),
  n('archiveAfterDays', 'Archive after (days)', 'Moves data out of this store. 0 = never. Unset = default.', undefined, 0, 36_500),
  n('compressionRatio', 'Compression ratio', '2 = stored at half the logical size.', 1, 1, 100),
  n('storageCostPerGBMonth', 'Cost per GB / month', 'Unset = storage not costed.'),
  {
    key: 'onFull',
    label: 'When storage is full',
    doc: 'reject-writes keeps serving reads; unavailable fails everything.',
    def: 'reject-writes',
    kind: 'enum',
    options: ['reject-writes', 'unavailable'],
  },
];

export function capacityFields(type: string): CapacityField[] {
  if (type === 'client') return [];
  const out: CapacityField[] = [];
  if (type === 'apiServer') {
    out.push(
      n('connectionsPerInstance', 'DB connections / instance', 'Connections each instance opens to every database it calls.', 10),
      ...AUTOSCALE_TIMING.map((f) => ({ ...f, when: (p: Record<string, unknown>) => p.autoscale === true })),
    );
  } else if (type === 'worker') {
    const on = (_: Record<string, unknown>, g: Record<string, unknown>) => g.autoscale === true;
    out.push(
      n('connectionsPerInstance', 'DB connections / instance', 'Connections each instance opens to every database it calls.', 10),
      { key: 'autoscale', label: 'Autoscale', doc: 'Add workers automatically as load rises.', def: false, kind: 'boolean' },
      { ...n('maxInstances', 'Maximum instances', 'Autoscaler ceiling.', 20, 1, 500), when: on },
      { ...n('targetUtilPct', 'Target utilisation (%)', 'Utilisation the autoscaler aims for.', 70, 1, 99), when: on },
      ...AUTOSCALE_TIMING.map((f) => ({ ...f, when: on })),
    );
  }
  if (FRONT_DOOR_TYPES.has(type)) {
    out.push(n('maxConnections', 'Max connections / instance', 'Concurrent client connections one instance holds.', 100_000, 1));
  }
  if (type === 'sqlDatabase') {
    out.push(n('maxConnections', 'Max connections / instance', 'Server-side connection limit (not the query pool).', 500, 1));
  }
  if (STORE_TYPES.has(type)) {
    out.push(
      ...(type === 'objectStore'
        ? STORAGE.map((f) => (f.key === 'storageGB' ? { ...f, def: 0 } : f))
        : STORAGE),
    );
  }
  if (type === 'cache') {
    out.push(
      n('memoryGB', 'Cache memory (GB)', 'When the working set outgrows this, the hit ratio falls.', 4, 0.001),
      n('keyKBPerActiveUser', 'Cached KB / active user', 'Size of one active user’s share of the working set.', 50),
      n('ttlHours', 'TTL (hours)', 'Entries older than this expire, shrinking the working set.', 24, 0.001),
      {
        key: 'writePolicy',
        label: 'Write policy',
        doc: 'Writes always reach the origin; write-through also fills the cache.',
        def: 'write-around',
        kind: 'enum',
        options: ['write-around', 'write-through'],
      },
    );
  }
  if (BUFFER_TYPES.has(type)) {
    out.push(
      n('maxBacklog', 'Max backlog (messages)', 'Publishes beyond this are rejected.', 10_000_000, 1),
      n('maxDeliveryAttempts', 'Delivery attempts', 'Attempts before a failing message leaves the queue.', 3, 1, 20),
      { key: 'deadLetter', label: 'Dead-letter queue', doc: 'On: exhausted messages are parked. Off: they are lost.', def: true, kind: 'boolean' },
    );
  }
  return [...out, ...COMMON];
}

export function growthParams(params: Record<string, unknown>): Record<string, unknown> {
  const g = params.growth;
  return g && typeof g === 'object' && !Array.isArray(g) ? (g as Record<string, unknown>) : {};
}

/** Read a numeric growth setting, falling back to the field default. */
export function gnum(type: string, params: Record<string, unknown>, key: string): number | undefined {
  const v = growthParams(params)[key];
  const field = capacityFields(type).find((f) => f.key === key);
  if (typeof v === 'number' && Number.isFinite(v)) {
    return Math.min(field?.max ?? Infinity, Math.max(field?.min ?? -Infinity, v));
  }
  return typeof field?.def === 'number' ? field.def : undefined;
}

export function gstr(type: string, params: Record<string, unknown>, key: string): string {
  const v = growthParams(params)[key];
  const field = capacityFields(type).find((f) => f.key === key);
  if (typeof v === 'string' && field?.options?.includes(v)) return v;
  return String(field?.def ?? '');
}

export function gbool(type: string, params: Record<string, unknown>, key: string): boolean {
  const v = growthParams(params)[key];
  if (typeof v === 'boolean') return v;
  return capacityFields(type).find((f) => f.key === key)?.def === true;
}

/** The param holding a node's horizontal instance count, if it has one. */
export function instanceParam(type: string): string | null {
  if (type === 'apiServer' || type === 'worker') return 'replicas';
  if (type === 'loadBalancer' || type === 'apiGateway') return 'instances';
  return null;
}

/** Machines this node stands for — used for cost and connection limits. */
export function instancesOf(type: string, params: Record<string, unknown>): number {
  const int = (key: string, d: number) => {
    const v = params[key];
    return Math.max(0, Math.round(typeof v === 'number' ? v : d));
  };
  const key = instanceParam(type);
  if (key) return Math.max(1, int(key, 1));
  if (type === 'sqlDatabase') {
    const arch = String(params.architecture ?? 'primary-replica');
    if (arch === 'primary-replica') return 1 + int('readReplicas', 0);
    if (arch === 'multi-primary') return Math.max(1, int('primaries', 3));
    if (arch === 'sharded') return Math.max(1, int('shards', 4));
    return 1;
  }
  if (type === 'searchIndex') return Math.max(1, int('shards', 5)) * (1 + int('replicas', 1));
  return 1;
}

/** Model-validated params (defaults merged), keeping the `growth` block. */
export function effectiveParams(node: NodeSpec): { params: Record<string, unknown>; invalid: string | null } {
  const model = getModel(node.type);
  const merged = { ...model.defaultParams, ...node.params };
  const parsed = model.paramSchema.safeParse(merged);
  const growth = growthParams(node.params);
  if (parsed.success) {
    return { params: { ...(parsed.data as Record<string, unknown>), growth }, invalid: null };
  }
  const issue = parsed.error.issues[0];
  return {
    params: { ...model.defaultParams, growth },
    invalid: `${node.label ?? node.type}: invalid ${issue?.path.join('.') ?? 'configuration'} (${issue?.message ?? ''}) — defaults used.`,
  };
}

/** The component model's steady-state metrics at `inflow`, safe at zero load. */
export function solveNode(
  node: NodeSpec,
  params: Record<string, unknown>,
  inflow: number,
  downstreamErrorRate = 0,
): NodeMetrics {
  const model = getModel(node.type);
  // The queueing formulas report λ = 0 as unstable; an idle node is just idle.
  if (!(inflow > 1e-9)) return idleMetrics(1);
  const p =
    node.type === 'apiServer' ? { ...params, autoscale: false } : params; // instances are set by the growth autoscaler
  return model.solve({ node, params: p, inflow, downstreamErrorRate }).metrics;
}

/**
 * Requests/sec at which the node's utilisation reaches 1. Every model reports
 * ρ linear in λ, so one probe gives the ceiling without per-type formulas.
 */
export function capacityOf(node: NodeSpec, params: Record<string, unknown>): number {
  if (node.type === 'client') return Infinity;
  const rho = solveNode(node, params, 1).rho;
  return rho > 0 && Number.isFinite(rho) ? 1 / rho : Infinity;
}

/** CPU / memory split of utilisation for the resource-sized compute tiers. */
export function computeShares(type: ComponentType, params: Record<string, unknown>, rho: number) {
  if (type !== 'apiServer' && type !== 'worker') return null;
  const s = deriveConcurrency(params);
  return {
    cpu: rho * (s.concurrency / s.cpuSlots),
    memory: Number.isFinite(s.memSlots) ? rho * (s.concurrency / s.memSlots) : null,
  };
}
