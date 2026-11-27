export type RoutingPolicy = "round-robin" | "least-outstanding" | "linucb";

export type WorkloadType = "default" | "compute" | "io";

export interface RequestContext {
  workloadType: WorkloadType;
  /** Normalized request complexity in [0, 1]. */
  complexity: number;
}

export interface RoutingOutcome {
  latencyMs: number;
  success: boolean;
  statusCode: number;
}

export interface BackendSelection {
  url: string;
  index: number;
  routingTimeUs: number;
  /** Must be called when the downstream request completes or fails. */
  release: (outcome?: RoutingOutcome) => number | undefined;
}

export interface LinUcbArmSnapshot {
  backend: string;
  pulls: number;
  theta: number[];
  meanRewardEstimate: number;
}

export interface LinUcbHyperparameters {
  alpha: number;
  lambda: number;
  discountFactor: number;
  rewardTauMs: number;
  concurrencyScale: number;
}
