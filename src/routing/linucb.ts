import {
  choleskyDecompose,
  dot,
  identityMatrix,
  solveWithCholesky,
  zerosVector,
} from "../ml/linalg.js";
import { DEFAULT_BACKENDS } from "./roundRobin.js";
import type {
  BackendSelection,
  LinUcbArmSnapshot,
  LinUcbHyperparameters,
  RequestContext,
  RoutingOutcome,
} from "./types.js";

export const LINUCB_FEATURE_DIM = 5;

export const DEFAULT_LINUCB_CONFIG: LinUcbHyperparameters = {
  alpha: 0.35,
  lambda: 0.35,
  discountFactor: 0.985,
  rewardTauMs: 200,
  concurrencyScale: 10,
};

interface ArmState {
  A: number[][];
  b: number[];
  pulls: number;
  lastRewardEstimate: number;
}

export interface LinUcbDecisionDetails {
  index: number;
  url: string;
  score: number;
  expectedReward: number;
  explorationBonus: number;
  context: number[];
}

export function computeLatencyReward(
  outcome: RoutingOutcome,
  rewardTauMs: number,
): number {
  if (!outcome.success || outcome.statusCode >= 500) {
    return 0;
  }
  const latency = Math.max(0, outcome.latencyMs);
  return 1 / (1 + latency / rewardTauMs);
}

/**
 * Disjoint LinUCB (Li et al., 2010) extended with optional exponential discounting
 * (Russac et al., 2019) for non-stationary backend latencies and failure recovery.
 *
 * Feature vector x_{t,a} in R^5:
 *   [1, isCompute, isIo, complexity, min(inFlight_a / concurrencyScale, 2)]
 *
 * Scoring rule:
 *   p_{t,a} = theta_a^T x_{t,a} + alpha * sqrt(x_{t,a}^T A_a^{-1} x_{t,a})
 * where theta_a = A_a^{-1} b_a.
 */
export class LinUcbRouter {
  private readonly backends: readonly string[];
  private config: LinUcbHyperparameters;
  private arms: ArmState[];
  private outstanding: number[];

  constructor(
    backends: readonly string[] = DEFAULT_BACKENDS,
    config: Partial<LinUcbHyperparameters> = {},
  ) {
    if (backends.length === 0) {
      throw new Error("LinUcbRouter requires at least one backend");
    }
    this.backends = [...backends];
    this.config = { ...DEFAULT_LINUCB_CONFIG, ...config };
    this.validateConfig(this.config);
    this.arms = this.createInitialArms();
    this.outstanding = this.backends.map(() => 0);
  }

  private validateConfig(cfg: LinUcbHyperparameters): void {
    if (cfg.alpha < 0) {
      throw new Error(`alpha must be >= 0, got ${cfg.alpha}`);
    }
    if (cfg.lambda <= 0) {
      throw new Error(`lambda must be > 0, got ${cfg.lambda}`);
    }
    if (cfg.discountFactor <= 0 || cfg.discountFactor > 1) {
      throw new Error(`discountFactor must be in (0, 1], got ${cfg.discountFactor}`);
    }
    if (cfg.rewardTauMs <= 0) {
      throw new Error(`rewardTauMs must be > 0, got ${cfg.rewardTauMs}`);
    }
    if (cfg.concurrencyScale <= 0) {
      throw new Error(`concurrencyScale must be > 0, got ${cfg.concurrencyScale}`);
    }
  }

  private createInitialArms(): ArmState[] {
    return this.backends.map(() => ({
      A: identityMatrix(LINUCB_FEATURE_DIM, this.config.lambda),
      b: zerosVector(LINUCB_FEATURE_DIM),
      pulls: 0,
      lastRewardEstimate: 0,
    }));
  }

  buildContext(request: RequestContext, armIndex: number): number[] {
    const inFlight = this.outstanding[armIndex] ?? 0;
    const inFlightNorm = Math.min(inFlight / this.config.concurrencyScale, 2);
    const complexity = Math.min(Math.max(request.complexity, 0), 1);

    return [
      1,
      request.workloadType === "compute" ? 1 : 0,
      request.workloadType === "io" ? 1 : 0,
      complexity,
      inFlightNorm,
    ];
  }

  scoreArm(armIndex: number, context: readonly number[]): {
    score: number;
    expectedReward: number;
    explorationBonus: number;
  } {
    const arm = this.arms[armIndex];
    if (arm === undefined) {
      throw new Error(`Invalid arm index: ${armIndex}`);
    }

    const lower = choleskyDecompose(arm.A);
    const theta = solveWithCholesky(lower, arm.b);
    const aInvX = solveWithCholesky(lower, context);

    const expectedReward = dot(theta, context);
    const variance = Math.max(0, dot(context, aInvX));
    const explorationBonus = this.config.alpha * Math.sqrt(variance);

    return {
      score: expectedReward + explorationBonus,
      expectedReward,
      explorationBonus,
    };
  }

  selectBackend(request: RequestContext = { workloadType: "default", complexity: 0.5 }): BackendSelection {
    const startNs = process.hrtime.bigint();

    let bestDecision: LinUcbDecisionDetails | undefined;

    // Standard UCB initialization: ensure every arm is probed at least once
    // before applying UCB scoring (prevents arm-0 lock-in when alpha < 1).
    for (let i = 0; i < this.backends.length; i++) {
      const arm = this.arms[i]!;
      if (arm.pulls + (this.outstanding[i] ?? 0) === 0) {
        const context = this.buildContext(request, i);
        bestDecision = {
          index: i,
          url: this.backends[i]!,
          score: Number.POSITIVE_INFINITY,
          expectedReward: 0,
          explorationBonus: Number.POSITIVE_INFINITY,
          context,
        };
        break;
      }
    }

    if (bestDecision === undefined) {
      for (let i = 0; i < this.backends.length; i++) {
        const context = this.buildContext(request, i);
        const { score, expectedReward, explorationBonus } = this.scoreArm(i, context);

        if (bestDecision === undefined || score > bestDecision.score + 1e-12) {
          bestDecision = {
            index: i,
            url: this.backends[i]!,
            score,
            expectedReward,
            explorationBonus,
            context,
          };
        }
      }
    }

    const chosen = bestDecision!;
    this.arms[chosen.index]!.lastRewardEstimate = chosen.expectedReward;
    this.outstanding[chosen.index]!++;

    const routingTimeUs = Number(process.hrtime.bigint() - startNs) / 1000;
    let released = false;

    return {
      url: chosen.url,
      index: chosen.index,
      routingTimeUs,
      release: (outcome?: RoutingOutcome) => {
        if (released) {
          return undefined;
        }
        released = true;
        this.outstanding[chosen.index] = Math.max(0, this.outstanding[chosen.index]! - 1);

        if (outcome === undefined) {
          return undefined;
        }

        const updateStartNs = process.hrtime.bigint();
        const reward = computeLatencyReward(outcome, this.config.rewardTauMs);
        this.update(chosen.index, chosen.context, reward);
        return Number(process.hrtime.bigint() - updateStartNs) / 1000;
      },
    };
  }

  update(armIndex: number, context: readonly number[], reward: number): void {
    const chosenArm = this.arms[armIndex];
    if (chosenArm === undefined) {
      throw new Error(`Invalid arm index: ${armIndex}`);
    }
    if (context.length !== LINUCB_FEATURE_DIM) {
      throw new Error(`Expected context of dim ${LINUCB_FEATURE_DIM}, got ${context.length}`);
    }

    const gamma = this.config.discountFactor;
    if (gamma < 1) {
      const priorWeight = (1 - gamma) * this.config.lambda;
      for (const arm of this.arms) {
        for (let r = 0; r < LINUCB_FEATURE_DIM; r++) {
          const row = arm.A[r]!;
          for (let c = 0; c < LINUCB_FEATURE_DIM; c++) {
            row[c] = gamma * row[c]! + (r === c ? priorWeight : 0);
          }
          arm.b[r] = gamma * arm.b[r]!;
        }
      }
    }

    for (let r = 0; r < LINUCB_FEATURE_DIM; r++) {
      const row = chosenArm.A[r]!;
      const xr = context[r]!;
      for (let c = 0; c < LINUCB_FEATURE_DIM; c++) {
        row[c] = row[c]! + xr * context[c]!;
      }
      chosenArm.b[r] = chosenArm.b[r]! + reward * xr;
    }

    chosenArm.pulls++;
  }

  getConfig(): LinUcbHyperparameters {
    return { ...this.config };
  }

  updateConfig(partial: Partial<LinUcbHyperparameters>): void {
    const next: LinUcbHyperparameters = { ...this.config, ...partial };
    this.validateConfig(next);
    const lambdaChanged = next.lambda !== this.config.lambda;
    this.config = next;
    if (lambdaChanged) {
      this.reset();
    }
  }

  getSnapshots(): LinUcbArmSnapshot[] {
    return this.arms.map((arm, idx) => {
      const lower = choleskyDecompose(arm.A);
      const theta = solveWithCholesky(lower, arm.b);
      return {
        backend: this.backends[idx]!,
        pulls: arm.pulls,
        theta,
        meanRewardEstimate: arm.lastRewardEstimate,
      };
    });
  }

  getOutstanding(): readonly number[] {
    return [...this.outstanding];
  }

  reset(): void {
    this.arms = this.createInitialArms();
    this.outstanding = this.backends.map(() => 0);
  }
}
