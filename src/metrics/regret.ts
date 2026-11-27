import { computeLatencyReward } from "../routing/linucb.js";
import type { WorkloadType } from "../routing/types.js";
import type { RequestMetricRecord } from "./stats.js";

/**
 * Ground-truth backend behavior profile for a scenario phase.
 * Used strictly offline by the regret evaluator to define an Oracle policy.
 *
 * Explicit Oracle assumptions:
 * 1. The Oracle knows each backend's true expected latency for the given
 *    request type and complexity in the current phase, plus whether it is down.
 * 2. The Oracle ignores stochastic jitter (evaluates expected latency).
 * 3. For simplicity, the offline single-request Oracle evaluates expected latency
 *    at zero-queue baseline (or optional concurrency level).
 */
export interface BackendModelSpec {
  url: string;
  baseDelayMs: number;
  computeMultiplier: number;
  ioMultiplier: number;
  failRate: number;
  down: boolean;
}

export interface RegretPoint {
  step: number;
  instantaneousRewardRegret: number;
  cumulativeRewardRegret: number;
  instantaneousLatencyRegretMs: number;
  cumulativeLatencyRegretMs: number;
  oracleOptimalBackend: string;
  chosenBackend: string;
  optimalChoice: boolean;
}

export interface RegretReport {
  policy: string;
  totalSteps: number;
  cumulativeRewardRegret: number;
  meanRewardRegret: number;
  cumulativeLatencyRegretMs: number;
  meanLatencyRegretMs: number;
  optimalActionRate: number;
  checkpoints: RegretPoint[];
}

export function expectedBackendLatencyMs(
  spec: BackendModelSpec,
  workloadType: WorkloadType,
  complexity: number,
): number {
  if (spec.down || spec.failRate >= 1) {
    return Number.POSITIVE_INFINITY;
  }
  const typeFactor =
    workloadType === "compute"
      ? spec.computeMultiplier
      : workloadType === "io"
        ? spec.ioMultiplier
        : 1;
  const complexityFactor = 0.5 + Math.min(Math.max(complexity, 0), 1);
  return spec.baseDelayMs * typeFactor * complexityFactor;
}

export function expectedBackendReward(
  spec: BackendModelSpec,
  workloadType: WorkloadType,
  complexity: number,
  rewardTauMs: number,
): number {
  if (spec.down || spec.failRate >= 1) {
    return 0;
  }
  const expectedLatency = expectedBackendLatencyMs(spec, workloadType, complexity);
  const successProb = 1 - Math.min(Math.max(spec.failRate, 0), 1);
  const successReward = computeLatencyReward(
    { latencyMs: expectedLatency, success: true, statusCode: 200 },
    rewardTauMs,
  );
  return successProb * successReward;
}

export function evaluateRegret(
  policy: string,
  records: readonly RequestMetricRecord[],
  phaseSpecsForStep: (stepIndex: number) => readonly BackendModelSpec[],
  rewardTauMs = 1000,
  checkpointInterval = 25,
): RegretReport {
  let cumulativeRewardRegret = 0;
  let cumulativeLatencyRegretMs = 0;
  let optimalChoices = 0;
  const checkpoints: RegretPoint[] = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const specs = phaseSpecsForStep(rec.index);
    const workloadType = (rec.workloadType as WorkloadType) ?? "default";

    let bestSpec = specs[0];
    let bestReward = -1;
    let bestLatency = Number.POSITIVE_INFINITY;

    for (const spec of specs) {
      const expReward = expectedBackendReward(spec, workloadType, rec.complexity, rewardTauMs);
      if (expReward > bestReward) {
        bestReward = expReward;
        bestSpec = spec;
        bestLatency = expectedBackendLatencyMs(spec, workloadType, rec.complexity);
      }
    }

    const actualReward = computeLatencyReward(
      {
        latencyMs: rec.latencyMs,
        success: rec.success,
        statusCode: rec.statusCode,
      },
      rewardTauMs,
    );

    const instRewardRegret = bestReward - actualReward;
    const instLatencyRegret = Number.isFinite(bestLatency) ? rec.latencyMs - bestLatency : 0;

    cumulativeRewardRegret += instRewardRegret;
    cumulativeLatencyRegretMs += instLatencyRegret;

    const isOptimal = bestSpec !== undefined && rec.backend === bestSpec.url;
    if (isOptimal) {
      optimalChoices++;
    }

    if ((i + 1) % checkpointInterval === 0 || i === records.length - 1) {
      checkpoints.push({
        step: i + 1,
        instantaneousRewardRegret: instRewardRegret,
        cumulativeRewardRegret,
        instantaneousLatencyRegretMs: instLatencyRegret,
        cumulativeLatencyRegretMs,
        oracleOptimalBackend: bestSpec?.url ?? "unknown",
        chosenBackend: rec.backend,
        optimalChoice: isOptimal,
      });
    }
  }

  const totalSteps = records.length;
  return {
    policy,
    totalSteps,
    cumulativeRewardRegret,
    meanRewardRegret: totalSteps === 0 ? 0 : cumulativeRewardRegret / totalSteps,
    cumulativeLatencyRegretMs,
    meanLatencyRegretMs: totalSteps === 0 ? 0 : cumulativeLatencyRegretMs / totalSteps,
    optimalActionRate: totalSteps === 0 ? 0 : optimalChoices / totalSteps,
    checkpoints,
  };
}
