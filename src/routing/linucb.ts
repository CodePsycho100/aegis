/**
 * Disjoint LinUCB (Li et al., 2010) with optional exponential discounting
 * for non-stationary backend latencies and failure recovery.
 *
 * Scoring rule per arm a:
 *   p(t,a) = theta_a^T x(t,a) + alpha * sqrt( x(t,a)^T A_a^{-1} x(t,a) )
 *
 * where theta_a = A_a^{-1} b_a  (ridge regression estimate).
 */

import {
  choleskyDecompose,
  dot,
  identityMatrix,
  solveWithCholesky,
  zerosVector,
} from "../ml/linalg.js";
import { DEFAULT_BACKENDS } from "./roundRobin.js";

export interface RoutingOutcome {
  latencyMs: number;
  success: boolean;
  statusCode: number;
}

export interface LinUcbHyperparameters {
  alpha: number;
  lambda: number;
  discountFactor: number;
  rewardTauMs: number;
  concurrencyScale: number;
}

export const LINUCB_FEATURE_DIM = 2;

export const DEFAULT_LINUCB_CONFIG: LinUcbHyperparameters = {
  alpha: 0.35,
  lambda: 0.35,
  discountFactor: 0.985,
  rewardTauMs: 200,
  concurrencyScale: 10,
};

/** Bounded reward r in [0, 1]: 0 on failure, 1/(1 + latency/tau) on success. */
export function computeLatencyReward(
  outcome: RoutingOutcome,
  rewardTauMs: number,
): number {
  if (!outcome.success || outcome.statusCode >= 500) return 0;
  return 1 / (1 + Math.max(0, outcome.latencyMs) / rewardTauMs);
}

interface ArmState {
  A: number[][];
  b: number[];
  pulls: number;
}

export class LinUcbRouter {
  private readonly backends: readonly string[];
  private config: LinUcbHyperparameters;
  private arms: ArmState[];
  private outstanding: number[];

  constructor(
    backends: readonly string[] = DEFAULT_BACKENDS,
    config: Partial<LinUcbHyperparameters> = {},
  ) {
    this.backends = [...backends];
    this.config = { ...DEFAULT_LINUCB_CONFIG, ...config };
    this.arms = this.initArms();
    this.outstanding = this.backends.map(() => 0);
  }

  private initArms(): ArmState[] {
    return this.backends.map(() => ({
      A: identityMatrix(LINUCB_FEATURE_DIM, this.config.lambda),
      b: zerosVector(LINUCB_FEATURE_DIM),
      pulls: 0,
    }));
  }

  /** Context vector x(t,a) in R^2: [1 (bias), inFlightNorm] */
  buildContext(armIndex: number): number[] {
    const inFlight = this.outstanding[armIndex] ?? 0;
    return [1, Math.min(inFlight / this.config.concurrencyScale, 2)];
  }

  /** UCB score = theta^T x + alpha * sqrt(x^T A^{-1} x) */
  scoreArm(armIndex: number, context: readonly number[]) {
    const arm = this.arms[armIndex]!;
    const lower = choleskyDecompose(arm.A);
    const theta = solveWithCholesky(lower, arm.b);
    const aInvX = solveWithCholesky(lower, context);
    const expected = dot(theta, context);
    const bonus = this.config.alpha * Math.sqrt(Math.max(0, dot(context, aInvX)));
    return { score: expected + bonus, expected, bonus };
  }

  selectBackend(): {
    url: string;
    index: number;
    release: (outcome?: RoutingOutcome) => void;
  } {
    let bestIdx = -1;
    let bestScore = -Infinity;
    let bestCtx: number[] = [];

    // Cold start: probe each arm at least once before scoring
    for (let i = 0; i < this.backends.length; i++) {
      if (this.arms[i]!.pulls + (this.outstanding[i] ?? 0) === 0) {
        bestIdx = i;
        bestCtx = this.buildContext(i);
        break;
      }
    }

    // Normal UCB selection
    if (bestIdx === -1) {
      for (let i = 0; i < this.backends.length; i++) {
        const ctx = this.buildContext(i);
        const { score } = this.scoreArm(i, ctx);
        if (score > bestScore + 1e-12) {
          bestIdx = i;
          bestScore = score;
          bestCtx = ctx;
        }
      }
    }

    this.outstanding[bestIdx]!++;
    const chosenIdx = bestIdx;
    const chosenCtx = bestCtx;
    let released = false;

    return {
      url: this.backends[chosenIdx]!,
      index: chosenIdx,
      release: (outcome?: RoutingOutcome) => {
        if (released) return;
        released = true;
        this.outstanding[chosenIdx] = Math.max(0, this.outstanding[chosenIdx]! - 1);
        if (outcome) {
          const reward = computeLatencyReward(outcome, this.config.rewardTauMs);
          this.update(chosenIdx, chosenCtx, reward);
        }
      },
    };
  }

  /** Online update: discount all arms, then add new observation to chosen arm. */
  update(armIndex: number, context: readonly number[], reward: number): void {
    const gamma = this.config.discountFactor;

    if (gamma < 1) {
      const prior = (1 - gamma) * this.config.lambda;
      for (const arm of this.arms) {
        for (let r = 0; r < LINUCB_FEATURE_DIM; r++) {
          for (let c = 0; c < LINUCB_FEATURE_DIM; c++) {
            arm.A[r]![c] = gamma * arm.A[r]![c]! + (r === c ? prior : 0);
          }
          arm.b[r] = gamma * arm.b[r]!;
        }
      }
    }

    const arm = this.arms[armIndex]!;
    for (let r = 0; r < LINUCB_FEATURE_DIM; r++) {
      for (let c = 0; c < LINUCB_FEATURE_DIM; c++) {
        arm.A[r]![c]! += context[r]! * context[c]!;
      }
      arm.b[r]! += reward * context[r]!;
    }
    arm.pulls++;
  }

  updateConfig(partial: Partial<LinUcbHyperparameters>): void {
    const lambdaChanged = partial.lambda !== undefined && partial.lambda !== this.config.lambda;
    this.config = { ...this.config, ...partial };
    if (lambdaChanged) this.reset();
  }

  reset(): void {
    this.arms = this.initArms();
    this.outstanding = this.backends.map(() => 0);
  }
}
