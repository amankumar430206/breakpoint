/** Public API surface of the growth simulation engine. */

export type {
  GrowthConfig,
  GrowthResult,
  GrowthEvent,
  DayRecord,
  NodeDay,
  EdgeDay,
  Issue,
  Recommendation,
  DesignChange,
  Verdict,
  Summary,
  Severity,
  Resource,
  Thresholds,
  Band,
  TrafficEvent,
  TrafficEventKind,
  TrafficPattern,
  GrowthModelKind,
  Granularity,
  GrowthInterval,
  ScheduledChange,
} from './types';
export { SEVERITY_RANK } from './types';

export {
  defaultGrowthConfig,
  validateGrowthConfig,
  SCENARIO_PRESETS,
  MAX_DAYS,
  MAX_USERS,
  type ConfigCheck,
  type ScenarioPreset,
} from './config';

export {
  userSeries,
  activeUsers,
  requestsPerActiveUser,
  dayMultipliers,
  hourWeights,
  hourlySegments,
  dailySegments,
  type Segment,
} from './traffic';

export {
  capacityFields,
  capacityOf,
  instancesOf,
  instanceParam,
  effectiveParams,
  gnum,
  gstr,
  gbool,
  growthParams,
  solveNode,
  computeShares,
  STORE_TYPES,
  BUFFER_TYPES,
  CONNECTING_TYPES,
  FRONT_DOOR_TYPES,
  type CapacityField,
} from './capacity';

export { propagate, type PropagationCtx, type PropagationResult, type NodeState, type EdgeState } from './graph';

export { runGrowth, type GrowthSimInput } from './simulate';

export { detectIssues } from './detect';

export { buildRecommendations, applyChange } from './recommend';

export { compareRuns, type Comparison, type ComparisonMetric, type DayComparison } from './compare';
