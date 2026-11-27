import type { BackendModelSpec } from "../metrics/regret.js";
import type { WorkloadType } from "../routing/types.js";

export interface WorkloadItem {
  index: number;
  workloadType: WorkloadType;
  complexity: number;
}

export interface BackendRuntimePatch {
  baseDelayMs: number;
  jitterMs?: number;
  failRate?: number;
  computeMultiplier?: number;
  ioMultiplier?: number;
  concurrencyPenaltyMs?: number;
  spikeProb?: number;
  spikeMs?: number;
  down?: boolean;
}

export interface ScenarioPhase {
  startAtRequest: number;
  label: string;
  /** Positional configs corresponding to gateway backends[0..K-1]. */
  backends: readonly BackendRuntimePatch[];
}

export interface ResearchScenario {
  name: string;
  description: string;
  totalRequests: number;
  concurrency: number;
  workloadPattern: "uniform-default" | "mixed" | "workload-shift";
  phases: readonly ScenarioPhase[];
}

/** Deterministic PRNG (Mulberry32) so all policies see identical workloads. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateWorkload(
  totalRequests: number,
  pattern: ResearchScenario["workloadPattern"],
  seed = 42,
): WorkloadItem[] {
  const rand = mulberry32(seed);
  const items: WorkloadItem[] = [];

  for (let i = 0; i < totalRequests; i++) {
    let workloadType: WorkloadType = "default";
    let complexity = 0.5;

    if (pattern === "mixed") {
      const r = rand();
      workloadType = r < 0.45 ? "compute" : r < 0.9 ? "io" : "default";
      complexity = 0.2 + rand() * 0.7;
    } else if (pattern === "workload-shift") {
      const r = rand();
      const firstHalf = i < Math.floor(totalRequests / 2);
      if (firstHalf) {
        workloadType = r < 0.8 ? "io" : "compute";
      } else {
        workloadType = r < 0.8 ? "compute" : "io";
      }
      complexity = 0.3 + rand() * 0.6;
    }

    items.push({
      index: i,
      workloadType,
      complexity: Number(complexity.toFixed(3)),
    });
  }

  return items;
}

export function toBackendModelSpecs(
  backendUrls: readonly string[],
  phase: ScenarioPhase,
): BackendModelSpec[] {
  return backendUrls.map((url, idx) => {
    const cfg = phase.backends[idx] ?? phase.backends[phase.backends.length - 1]!;
    return {
      url,
      baseDelayMs: cfg.baseDelayMs,
      computeMultiplier: cfg.computeMultiplier ?? 1,
      ioMultiplier: cfg.ioMultiplier ?? 1,
      failRate: cfg.failRate ?? 0,
      down: cfg.down ?? false,
    };
  });
}

export function resolvePhaseForStep(
  phases: readonly ScenarioPhase[],
  stepIndex: number,
): ScenarioPhase {
  let active = phases[0]!;
  for (const phase of phases) {
    if (stepIndex >= phase.startAtRequest) {
      active = phase;
    }
  }
  return active;
}

export const RESEARCH_SCENARIOS: Record<string, ResearchScenario> = {
  homogeneous: {
    name: "homogeneous",
    description: "Three identical backends (60ms each) to measure ML exploration overhead.",
    totalRequests: 150,
    concurrency: 8,
    workloadPattern: "uniform-default",
    phases: [
      {
        startAtRequest: 0,
        label: "identical-60ms",
        backends: [
          { baseDelayMs: 60 },
          { baseDelayMs: 60 },
          { baseDelayMs: 60 },
        ],
      },
    ],
  },

  heterogeneous: {
    name: "heterogeneous",
    description: "Fixed asymmetric latencies (250ms / 20ms / 100ms, preserving 25:2:10 ratio).",
    totalRequests: 180,
    concurrency: 8,
    workloadPattern: "uniform-default",
    phases: [
      {
        startAtRequest: 0,
        label: "asymmetric-fixed",
        backends: [
          { baseDelayMs: 250 },
          { baseDelayMs: 20 },
          { baseDelayMs: 100 },
        ],
      },
    ],
  },

  "sudden-shift": {
    name: "sudden-shift",
    description: "Mid-run regime shift where fast backend B degrades and slow backend A improves.",
    totalRequests: 240,
    concurrency: 8,
    workloadPattern: "uniform-default",
    phases: [
      {
        startAtRequest: 0,
        label: "phase-1-b-fast",
        backends: [
          { baseDelayMs: 180 },
          { baseDelayMs: 20 },
          { baseDelayMs: 110 },
        ],
      },
      {
        startAtRequest: 120,
        label: "phase-2-a-fast-b-slow",
        backends: [
          { baseDelayMs: 20 },
          { baseDelayMs: 220 },
          { baseDelayMs: 110 },
        ],
      },
    ],
  },

  "workload-affinity": {
    name: "workload-affinity",
    description:
      "Workload shift (io -> compute) across specialized backends: A fast on compute, B fast on io.",
    totalRequests: 240,
    concurrency: 8,
    workloadPattern: "workload-shift",
    phases: [
      {
        startAtRequest: 0,
        label: "specialized-backends",
        backends: [
          { baseDelayMs: 45, computeMultiplier: 0.4, ioMultiplier: 3.5 },
          { baseDelayMs: 45, computeMultiplier: 3.5, ioMultiplier: 0.4 },
          { baseDelayMs: 85, computeMultiplier: 1.0, ioMultiplier: 1.0 },
        ],
      },
    ],
  },

  "concurrent-saturation": {
    name: "concurrent-saturation",
    description:
      "High concurrency where fast backend B suffers severe contention penalty while A and C scale.",
    totalRequests: 200,
    concurrency: 16,
    workloadPattern: "uniform-default",
    phases: [
      {
        startAtRequest: 0,
        label: "contention",
        backends: [
          { baseDelayMs: 65, concurrencyPenaltyMs: 2 },
          { baseDelayMs: 15, concurrencyPenaltyMs: 20 },
          { baseDelayMs: 90, concurrencyPenaltyMs: 2 },
        ],
      },
    ],
  },

  "latency-spikes": {
    name: "latency-spikes",
    description: "Backend B has low base latency (20ms) but 20% probability of 280ms tail spikes.",
    totalRequests: 200,
    concurrency: 8,
    workloadPattern: "uniform-default",
    phases: [
      {
        startAtRequest: 0,
        label: "tail-spikes",
        backends: [
          { baseDelayMs: 140, spikeProb: 0, spikeMs: 0 },
          { baseDelayMs: 20, spikeProb: 0.2, spikeMs: 280 },
          { baseDelayMs: 55, spikeProb: 0, spikeMs: 0 },
        ],
      },
    ],
  },

  "failure-recovery": {
    name: "failure-recovery",
    description: "Fast backend B crashes mid-run (503) and recovers later.",
    totalRequests: 270,
    concurrency: 6,
    workloadPattern: "uniform-default",
    phases: [
      {
        startAtRequest: 0,
        label: "healthy",
        backends: [
          { baseDelayMs: 140, down: false },
          { baseDelayMs: 20, down: false },
          { baseDelayMs: 80, down: false },
        ],
      },
      {
        startAtRequest: 90,
        label: "backend-b-down",
        backends: [
          { baseDelayMs: 140, down: false },
          { baseDelayMs: 20, down: true },
          { baseDelayMs: 80, down: false },
        ],
      },
      {
        startAtRequest: 180,
        label: "backend-b-recovered",
        backends: [
          { baseDelayMs: 140, down: false },
          { baseDelayMs: 20, down: false },
          { baseDelayMs: 80, down: false },
        ],
      },
    ],
  },

  "noisy-latency": {
    name: "noisy-latency",
    description: "High measurement jitter overlapping across backends.",
    totalRequests: 200,
    concurrency: 8,
    workloadPattern: "uniform-default",
    phases: [
      {
        startAtRequest: 0,
        label: "high-jitter",
        backends: [
          { baseDelayMs: 85, jitterMs: 55 },
          { baseDelayMs: 45, jitterMs: 55 },
          { baseDelayMs: 120, jitterMs: 55 },
        ],
      },
    ],
  },

  "exploration-overhead": {
    name: "exploration-overhead",
    description: "Short horizon heterogeneous benchmark for sweeping LinUCB exploration alpha.",
    totalRequests: 120,
    concurrency: 6,
    workloadPattern: "mixed",
    phases: [
      {
        startAtRequest: 0,
        label: "short-horizon",
        backends: [
          { baseDelayMs: 40, computeMultiplier: 0.6, ioMultiplier: 2.5 },
          { baseDelayMs: 40, computeMultiplier: 2.5, ioMultiplier: 0.6 },
          { baseDelayMs: 110, computeMultiplier: 1.0, ioMultiplier: 1.0 },
        ],
      },
    ],
  },

  "adaptation-speed": {
    name: "adaptation-speed",
    description: "Two rapid performance inversions for evaluating discount factor gamma.",
    totalRequests: 300,
    concurrency: 6,
    workloadPattern: "uniform-default",
    phases: [
      {
        startAtRequest: 0,
        label: "phase-1-b-fast",
        backends: [
          { baseDelayMs: 160 },
          { baseDelayMs: 20 },
          { baseDelayMs: 100 },
        ],
      },
      {
        startAtRequest: 100,
        label: "phase-2-c-fast",
        backends: [
          { baseDelayMs: 160 },
          { baseDelayMs: 180 },
          { baseDelayMs: 20 },
        ],
      },
      {
        startAtRequest: 200,
        label: "phase-3-a-fast",
        backends: [
          { baseDelayMs: 20 },
          { baseDelayMs: 180 },
          { baseDelayMs: 140 },
        ],
      },
    ],
  },
};
