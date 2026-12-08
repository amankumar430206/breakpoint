/** Before / after comparison of two growth simulation runs on the same seed. */
import type { GrowthResult, Issue, Verdict } from './types';

export interface ComparisonMetric {
  label: string;
  before: number | string | null;
  after: number | string | null;
  unit: string;
  improved: boolean | null;
}

export interface Comparison {
  metrics: ComparisonMetric[];
  resolvedIssues: Issue[];
  newIssues: Issue[];
  verdictBefore: Verdict;
  verdictAfter: Verdict;
  dayByDay: DayComparison[];
}

export interface DayComparison {
  day: number;
  beforeErrorRate: number;
  afterErrorRate: number;
  beforeP99: number;
  afterP99: number;
  beforeMaxUtil: number;
  afterMaxUtil: number;
}

export function compareRuns(before: GrowthResult, after: GrowthResult): Comparison {
  const metrics: ComparisonMetric[] = [];

  const addMetric = (
    label: string,
    bVal: number | null,
    aVal: number | null,
    unit: string,
    lowerIsBetter = true,
  ) => {
    let improved: boolean | null = null;
    if (bVal !== null && aVal !== null) {
      improved = lowerIsBetter ? aVal < bVal : aVal > bVal;
      if (Math.abs(aVal - bVal) < 1e-9) improved = null;
    }
    metrics.push({
      label,
      before: bVal !== null ? bVal : 'N/A',
      after: aVal !== null ? aVal : 'N/A',
      unit,
      improved,
    });
  };

  const bs = before.summary;
  const as_ = after.summary;

  addMetric('Peak error rate', bs.maxErrorRate * 100, as_.maxErrorRate * 100, '%');
  addMetric('Overall error rate', bs.errorRate * 100, as_.errorRate * 100, '%');
  addMetric('Peak p99 latency', bs.peakP99 * 1000, as_.peakP99 * 1000, 'ms');
  addMetric('Mean latency', bs.meanLatency * 1000, as_.meanLatency * 1000, 'ms');
  addMetric('Peak RPS', bs.peakRps, as_.peakRps, 'rps', false);
  addMetric('Failed requests', bs.failedRequests, as_.failedRequests, '');
  addMetric('Lost messages', bs.lostMessages, as_.lostMessages, '');
  addMetric('Final storage', bs.finalStorageGB, as_.finalStorageGB, 'GB');
  addMetric('Peak instances', bs.peakInstances, as_.peakInstances, '');
  addMetric('Failure events', bs.failureEvents, as_.failureEvents, '');

  const beforeIssueIds = new Set(before.issues.map((i) => `${i.nodeId}:${i.resource}`));
  const afterIssueIds = new Set(after.issues.map((i) => `${i.nodeId}:${i.resource}`));

  const resolvedIssues = before.issues.filter(
    (i) => !afterIssueIds.has(`${i.nodeId}:${i.resource}`),
  );
  const newIssues = after.issues.filter(
    (i) => !beforeIssueIds.has(`${i.nodeId}:${i.resource}`),
  );

  const maxDays = Math.max(before.days.length, after.days.length);
  const dayByDay: DayComparison[] = [];
  for (let i = 0; i < maxDays; i++) {
    const bd = before.days[i];
    const ad = after.days[i];
    dayByDay.push({
      day: i + 1,
      beforeErrorRate: bd?.errorRate ?? 0,
      afterErrorRate: ad?.errorRate ?? 0,
      beforeP99: bd?.latencyP99 ?? 0,
      afterP99: ad?.latencyP99 ?? 0,
      beforeMaxUtil: bd?.maxUtilization ?? 0,
      afterMaxUtil: ad?.maxUtilization ?? 0,
    });
  }

  return {
    metrics,
    resolvedIssues,
    newIssues,
    verdictBefore: before.verdict,
    verdictAfter: after.verdict,
    dayByDay,
  };
}
