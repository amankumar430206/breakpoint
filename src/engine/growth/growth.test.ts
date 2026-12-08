import { describe, it, expect } from 'vitest';
import {
  defaultGrowthConfig,
  validateGrowthConfig,
  SCENARIO_PRESETS,
  userSeries,
  activeUsers,
  dayMultipliers,
  hourWeights,
  hourlySegments,
  dailySegments,
  capacityFields,
  instancesOf,
  effectiveParams,
  gnum,
  runGrowth,
  compareRuns,
  applyChange,
  SEVERITY_RANK,
} from './index';
import type { GrowthConfig } from './types';
import type { NodeSpec, EdgeSpec } from '../types';

function cfg(overrides: Partial<GrowthConfig> = {}): GrowthConfig {
  return { ...defaultGrowthConfig(), ...overrides };
}

function miniDesign(): { nodes: NodeSpec[]; edges: EdgeSpec[] } {
  return {
    nodes: [
      { id: 'c1', type: 'client', position: { x: 0, y: 0 }, params: {} },
      {
        id: 'lb1',
        type: 'loadBalancer',
        position: { x: 200, y: 0 },
        params: { algorithm: 'round-robin' },
      },
      {
        id: 'api1',
        type: 'apiServer',
        position: { x: 400, y: 0 },
        params: { replicas: 2, serviceMs: 20, autoscale: true },
      },
      {
        id: 'db1',
        type: 'sqlDatabase',
        position: { x: 600, y: 0 },
        params: { architecture: 'primary-replica', readReplicas: 1, queryMs: 5 },
      },
    ],
    edges: [
      { id: 'e1', source: 'c1', target: 'lb1', params: {} },
      { id: 'e2', source: 'lb1', target: 'api1', params: {} },
      { id: 'e3', source: 'api1', target: 'db1', params: { callsPerRequest: 2 } },
    ],
  };
}

describe('GrowthConfig', () => {
  it('default config validates', () => {
    const result = validateGrowthConfig(defaultGrowthConfig());
    expect(result.ok).toBe(true);
  });

  it('rejects invalid durationDays', () => {
    const c = cfg({ durationDays: -1 });
    const result = validateGrowthConfig(c);
    expect(result.ok).toBe(false);
  });

  it('rejects peak multiplier too high for the pattern', () => {
    const c = cfg();
    c.traffic.peakMultiplier = 15;
    const result = validateGrowthConfig(c);
    expect(result.ok).toBe(false);
  });

  it('all presets produce valid configs', () => {
    for (const p of SCENARIO_PRESETS) {
      const applied = p.apply(defaultGrowthConfig());
      const result = validateGrowthConfig(applied);
      expect(result.ok, `Preset "${p.id}" invalid: ${!result.ok && result.errors}`).toBe(true);
    }
  });
});

describe('Traffic model', () => {
  it('userSeries linear produces the expected ramp', () => {
    const c = cfg({ durationDays: 5 });
    c.users.model = 'linear';
    c.users.initial = 100;
    c.users.linearPerDay = 10;
    const s = userSeries(c);
    expect(s).toHaveLength(5);
    expect(s[0]).toBe(100);
    expect(s[4]).toBe(140);
  });

  it('userSeries exponential grows multiplicatively', () => {
    const c = cfg({ durationDays: 3 });
    c.users.model = 'exponential';
    c.users.initial = 1000;
    c.users.exponentialDailyPct = 10;
    const s = userSeries(c);
    expect(s[0]).toBe(1000);
    expect(s[1]).toBeCloseTo(1100, 0);
    expect(s[2]).toBeCloseTo(1210, 0);
  });

  it('activeUsers applies dauPct', () => {
    const c = cfg();
    c.activity.dauPct = 25;
    expect(activeUsers(c, 1000)).toBe(250);
  });

  it('hourWeights for uniform pattern are all 1', () => {
    const c = cfg();
    c.traffic.pattern = 'uniform';
    const w = hourWeights(c);
    expect(w.every((v) => v === 1)).toBe(true);
  });

  it('hourWeights preserve daily volume (mean = 1)', () => {
    const c = cfg();
    c.traffic.pattern = 'peak';
    c.traffic.peakMultiplier = 4;
    const w = hourWeights(c);
    const avg = w.reduce((s, v) => s + v, 0) / 24;
    expect(avg).toBeCloseTo(1, 5);
  });

  it('dailySegments total duration is 86400s', () => {
    const c = cfg();
    const segs = dailySegments(c, 1);
    const total = segs.reduce((s, seg) => s + seg.duration, 0);
    expect(total).toBe(86400);
  });

  it('hourlySegments produces 24 one-hour segments', () => {
    const c = cfg();
    const segs = hourlySegments(c, 1);
    expect(segs).toHaveLength(24);
    expect(segs.every((s) => s.duration === 3600)).toBe(true);
  });

  it('dayMultipliers are deterministic given the same seed', () => {
    const c = cfg({ durationDays: 10 });
    const a = dayMultipliers(c);
    const b = dayMultipliers(c);
    expect(a).toEqual(b);
  });

  it('dayMultipliers differ with different seeds', () => {
    const c1 = cfg({ durationDays: 10, seed: 1 });
    const c2 = cfg({ durationDays: 10, seed: 42 });
    const a = dayMultipliers(c1);
    const b = dayMultipliers(c2);
    expect(a).not.toEqual(b);
  });
});

describe('Capacity helpers', () => {
  it('capacityFields returns non-empty for apiServer', () => {
    expect(capacityFields('apiServer').length).toBeGreaterThan(0);
  });

  it('capacityFields returns empty for client', () => {
    expect(capacityFields('client')).toHaveLength(0);
  });

  it('instancesOf counts replicas for apiServer', () => {
    expect(instancesOf('apiServer', { replicas: 4 })).toBe(4);
  });

  it('instancesOf counts primary + read replicas for sqlDatabase', () => {
    expect(
      instancesOf('sqlDatabase', { architecture: 'primary-replica', readReplicas: 2 }),
    ).toBe(3);
  });

  it('effectiveParams merges defaults', () => {
    const node: NodeSpec = {
      id: 'x',
      type: 'apiServer',
      position: { x: 0, y: 0 },
      params: { replicas: 3 },
    };
    const { params, invalid } = effectiveParams(node);
    expect(invalid).toBeNull();
    expect(params.replicas).toBe(3);
    // defaults are merged — at least one more key should exist beyond replicas+growth
    const keys = Object.keys(params).filter((k) => k !== 'growth');
    expect(keys.length).toBeGreaterThan(1);
  });

  it('gnum reads from growth block with fallback', () => {
    expect(gnum('sqlDatabase', { growth: { storageGB: 999 } }, 'storageGB')).toBe(999);
    expect(gnum('sqlDatabase', {}, 'storageGB')).toBe(500);
  });
});

describe('runGrowth', () => {
  it('produces a result for a minimal design', () => {
    const { nodes, edges } = miniDesign();
    const c = cfg({ durationDays: 7 });
    const result = runGrowth({ config: c, nodes, edges });
    expect(result.days).toHaveLength(7);
    expect(result.verdict).toBeDefined();
    expect(result.summary.totalRequests).toBeGreaterThan(0);
  });

  it('is deterministic: same seed → identical output', () => {
    const { nodes, edges } = miniDesign();
    const c = cfg({ durationDays: 5, seed: 42 });
    const a = runGrowth({ config: c, nodes: structuredClone(nodes), edges: structuredClone(edges) });
    const b = runGrowth({ config: c, nodes: structuredClone(nodes), edges: structuredClone(edges) });
    expect(a.days.map((d) => d.peakRps)).toEqual(b.days.map((d) => d.peakRps));
    expect(a.verdict).toEqual(b.verdict);
  });

  it('cancellation stops the run early', () => {
    const { nodes, edges } = miniDesign();
    const c = cfg({ durationDays: 30 });
    const signal = { aborted: true };
    const result = runGrowth({ config: c, nodes, edges, signal });
    expect(result.days.length).toBeLessThan(30);
  });

  it('reports no issues for an oversized architecture', () => {
    const { nodes, edges } = miniDesign();
    const api = nodes.find((n) => n.id === 'api1')!;
    api.params.replicas = 100;
    const c = cfg({ durationDays: 7 });
    c.users.initial = 100;
    c.users.model = 'linear';
    c.users.linearPerDay = 10;
    const result = runGrowth({ config: c, nodes, edges });
    const critical = result.issues.filter((i) => i.severity === 'critical' || i.severity === 'failed');
    expect(critical).toHaveLength(0);
  });

  it('detects issues under extreme load', () => {
    const { nodes, edges } = miniDesign();
    const api = nodes.find((n) => n.id === 'api1')!;
    api.params.replicas = 1;
    api.params.autoscale = false;
    const c = cfg({ durationDays: 30 });
    c.users.initial = 10_000_000;
    c.users.model = 'exponential';
    c.users.exponentialDailyPct = 10;
    c.activity.dauPct = 50;
    c.activity.sessionsPerActiveUser = 5;
    c.activity.requestsPerSession = 30;
    const result = runGrowth({ config: c, nodes, edges });
    // With 10M+ users, 1 replica, the system should at least have issues
    expect(result.issues.length).toBeGreaterThan(0);
    // Check that some events were raised
    expect(result.events.length).toBeGreaterThan(0);
  });

  it('each day has node entries for every usable node', () => {
    const { nodes, edges } = miniDesign();
    const c = cfg({ durationDays: 3 });
    const result = runGrowth({ config: c, nodes, edges });
    for (const d of result.days) {
      for (const n of nodes) {
        expect(d.nodes[n.id]).toBeDefined();
      }
    }
  });
});

describe('compareRuns', () => {
  it('shows improvements when scaling out', () => {
    const { nodes, edges } = miniDesign();
    const c = cfg({ durationDays: 10 });
    c.users.initial = 500_000;
    const before = runGrowth({ config: c, nodes: structuredClone(nodes), edges: structuredClone(edges) });

    const nodesAfter = structuredClone(nodes);
    nodesAfter.find((n) => n.id === 'api1')!.params.replicas = 10;
    const after = runGrowth({ config: c, nodes: nodesAfter, edges: structuredClone(edges) });

    const cmp = compareRuns(before, after);
    expect(cmp.metrics.length).toBeGreaterThan(0);
    expect(cmp.dayByDay).toHaveLength(10);
  });
});

describe('applyChange', () => {
  it('patches node params', () => {
    const { nodes, edges } = miniDesign();
    const { nodes: patched } = applyChange(nodes, edges, {
      addNodes: [],
      addEdges: [],
      removeEdges: [],
      nodeParams: [{ id: 'api1', patch: { replicas: 8 } }],
      edgeParams: [],
    });
    expect(patched.find((n) => n.id === 'api1')!.params.replicas).toBe(8);
  });

  it('removes edges', () => {
    const { nodes, edges } = miniDesign();
    const { edges: patched } = applyChange(nodes, edges, {
      addNodes: [],
      addEdges: [],
      removeEdges: ['e3'],
      nodeParams: [],
      edgeParams: [],
    });
    expect(patched.find((e) => e.id === 'e3')).toBeUndefined();
  });
});

describe('SEVERITY_RANK', () => {
  it('orders correctly', () => {
    expect(SEVERITY_RANK.healthy).toBeLessThan(SEVERITY_RANK.warning);
    expect(SEVERITY_RANK.warning).toBeLessThan(SEVERITY_RANK.critical);
    expect(SEVERITY_RANK.critical).toBeLessThan(SEVERITY_RANK.failed);
  });
});
