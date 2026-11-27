import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { evaluateRegret, type RegretReport } from "../metrics/regret.js";
import {
  summariesToCsv,
  summarizeBenchmark,
  type BenchmarkSummary,
  type RequestMetricRecord,
} from "../metrics/stats.js";
import type { LinUcbHyperparameters, RoutingPolicy } from "../routing/types.js";
import {
  generateWorkload,
  RESEARCH_SCENARIOS,
  resolvePhaseForStep,
  toBackendModelSpecs,
  type BackendRuntimePatch,
  type ResearchScenario,
  type ScenarioPhase,
  type WorkloadItem,
} from "./scenarios.js";

export interface BenchmarkCliOptions {
  gatewayUrl: string;
  policies: RoutingPolicy[];
  scenarioName: string;
  requests?: number;
  concurrency?: number;
  seed: number;
  alpha?: number;
  discountFactor?: number;
  outDir: string;
  tag?: string;
}

export interface PolicyRunOutput {
  summary: BenchmarkSummary;
  regret: RegretReport;
  records: RequestMetricRecord[];
}

export interface ScenarioRunReport {
  scenario: string;
  description: string;
  seed: number;
  totalRequests: number;
  concurrency: number;
  timestamp: string;
  linucbConfig: Partial<LinUcbHyperparameters>;
  results: PolicyRunOutput[];
}

function parseArgs(argv: readonly string[]): BenchmarkCliOptions {
  const opts: BenchmarkCliOptions = {
    gatewayUrl: "http://localhost:3000",
    policies: ["round-robin", "least-outstanding", "linucb"],
    scenarioName: "heterogeneous",
    seed: 42,
    outDir: "results",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case "--gateway":
        if (next !== undefined) {
          opts.gatewayUrl = next;
          i++;
        }
        break;
      case "--policy":
        if (next !== undefined) {
          if (next === "all") {
            opts.policies = ["round-robin", "least-outstanding", "linucb"];
          } else {
            opts.policies = next.split(",") as RoutingPolicy[];
          }
          i++;
        }
        break;
      case "--scenario":
        if (next !== undefined) {
          opts.scenarioName = next;
          i++;
        }
        break;
      case "--requests":
        if (next !== undefined) {
          opts.requests = Number(next);
          i++;
        }
        break;
      case "--concurrency":
        if (next !== undefined) {
          opts.concurrency = Number(next);
          i++;
        }
        break;
      case "--seed":
        if (next !== undefined) {
          opts.seed = Number(next);
          i++;
        }
        break;
      case "--alpha":
        if (next !== undefined) {
          opts.alpha = Number(next);
          i++;
        }
        break;
      case "--discount":
        if (next !== undefined) {
          opts.discountFactor = Number(next);
          i++;
        }
        break;
      case "--out":
        if (next !== undefined) {
          opts.outDir = next;
          i++;
        }
        break;
      case "--tag":
        if (next !== undefined) {
          opts.tag = next;
          i++;
        }
        break;
      default:
        break;
    }
  }

  return opts;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`HTTP ${res.status} from ${url}: ${txt}`);
  }
  return (await res.json()) as T;
}

async function configureBackend(
  backendUrl: string,
  patch: BackendRuntimePatch,
): Promise<void> {
  const fullPatch: Required<BackendRuntimePatch> = {
    baseDelayMs: patch.baseDelayMs,
    jitterMs: patch.jitterMs ?? 0,
    failRate: patch.failRate ?? 0,
    computeMultiplier: patch.computeMultiplier ?? 1,
    ioMultiplier: patch.ioMultiplier ?? 1,
    concurrencyPenaltyMs: patch.concurrencyPenaltyMs ?? 0,
    spikeProb: patch.spikeProb ?? 0,
    spikeMs: patch.spikeMs ?? 0,
    down: patch.down ?? false,
  };

  await fetchJson(`${backendUrl}/admin/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(fullPatch),
  });
}

async function applyPhase(
  backendUrls: readonly string[],
  phase: ScenarioPhase,
): Promise<void> {
  await Promise.all(
    backendUrls.map((url, idx) => {
      const cfg = phase.backends[idx] ?? phase.backends[phase.backends.length - 1]!;
      return configureBackend(url, cfg);
    }),
  );
}

export async function runPolicyWorkload(
  gatewayUrl: string,
  backendUrls: readonly string[],
  policy: RoutingPolicy,
  workload: readonly WorkloadItem[],
  concurrency: number,
  phases: readonly ScenarioPhase[],
): Promise<{
  records: RequestMetricRecord[];
  durationMs: number;
  learningOverheadsUs: number[];
}> {
  await fetchJson(`${gatewayUrl}/admin/reset`, { method: "POST" });

  let currentPhaseStart = -1;
  const applyPhaseIfNeeded = async (index: number) => {
    const targetPhase = resolvePhaseForStep(phases, index);
    if (targetPhase.startAtRequest > currentPhaseStart) {
      currentPhaseStart = targetPhase.startAtRequest;
      await applyPhase(backendUrls, targetPhase);
    }
  };

  // Ensure phase 0 is configured before the first request is dispatched.
  await applyPhaseIfNeeded(0);

  const records = new Array<RequestMetricRecord>(workload.length);
  let nextCursor = 0;
  let phaseChain = Promise.resolve();

  const wallStartNs = process.hrtime.bigint();

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextCursor++;
      if (idx >= workload.length) {
        return;
      }

      const item = workload[idx]!;
      // Serialize phase transitions cleanly so regime shifts take effect at exact step boundaries.
      phaseChain = phaseChain.then(() => applyPhaseIfNeeded(item.index));
      await phaseChain;

      const reqUrl = new URL("/work", gatewayUrl);
      reqUrl.searchParams.set("policy", policy);
      reqUrl.searchParams.set("type", item.workloadType);
      reqUrl.searchParams.set("complexity", String(item.complexity));

      const reqStartNs = process.hrtime.bigint();
      let statusCode = 502;
      let success = false;
      let backend = "unknown";
      let gatewayRoutingUs = 0;

      try {
        const res = await fetch(reqUrl);
        statusCode = res.status;
        success = res.ok;
        backend = res.headers.get("x-aegis-backend") ?? "unknown";
        gatewayRoutingUs = Number(res.headers.get("x-aegis-routing-us") ?? 0);
        await res.text();
      } catch {
        statusCode = 502;
        success = false;
      }

      const latencyMs = Number(process.hrtime.bigint() - reqStartNs) / 1_000_000;
      records[idx] = {
        index: item.index,
        policy,
        workloadType: item.workloadType,
        complexity: item.complexity,
        backend,
        statusCode,
        latencyMs,
        gatewayRoutingUs,
        success,
      };
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), workload.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const durationMs = Number(process.hrtime.bigint() - wallStartNs) / 1_000_000;

  // Query gateway /metrics to retrieve LinUCB learning overhead stats if applicable.
  let learningOverheadsUs: number[] = [];
  if (policy === "linucb") {
    const metricsRes = await fetchJson<{
      policies: Record<
        string,
        { learningOverheadUs?: { mean: number; p95: number; count: number } }
      >;
    }>(`${gatewayUrl}/metrics`);
    const linMetrics = metricsRes.policies["linucb"];
    if (linMetrics?.learningOverheadUs && linMetrics.learningOverheadUs.count > 0) {
      learningOverheadsUs = [linMetrics.learningOverheadUs.mean];
    }
  }

  return { records, durationMs, learningOverheadsUs };
}

export async function runScenarioBenchmark(
  options: BenchmarkCliOptions,
): Promise<ScenarioRunReport> {
  const baseScenario: ResearchScenario | undefined =
    RESEARCH_SCENARIOS[options.scenarioName];
  if (baseScenario === undefined) {
    throw new Error(
      `Unknown scenario "${options.scenarioName}". Available: ${Object.keys(RESEARCH_SCENARIOS).join(", ")}`,
    );
  }

  const totalRequests = options.requests ?? baseScenario.totalRequests;
  const concurrency = options.concurrency ?? baseScenario.concurrency;
  const workload = generateWorkload(
    totalRequests,
    baseScenario.workloadPattern,
    options.seed,
  );

  const health = await fetchJson<{ backends: string[] }>(`${options.gatewayUrl}/health`);
  const backendUrls = health.backends;

  const linucbPatch: Partial<LinUcbHyperparameters> = {};
  if (options.alpha !== undefined) {
    linucbPatch.alpha = options.alpha;
  }
  if (options.discountFactor !== undefined) {
    linucbPatch.discountFactor = options.discountFactor;
  }
  if (Object.keys(linucbPatch).length > 0) {
    await fetchJson(`${options.gatewayUrl}/admin/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(linucbPatch),
    });
  }

  const gatewayMetrics = await fetchJson<{
    linucb: { config: LinUcbHyperparameters };
  }>(`${options.gatewayUrl}/metrics`);
  const activeLinUcbConfig = gatewayMetrics.linucb.config;

  const results: PolicyRunOutput[] = [];

  for (const policy of options.policies) {
    const { records, durationMs } = await runPolicyWorkload(
      options.gatewayUrl,
      backendUrls,
      policy,
      workload,
      concurrency,
      baseScenario.phases,
    );

    const metricsRes = await fetchJson<{
      policies: Record<
        string,
        {
          learningOverheadUs?: {
            count: number;
            mean: number;
            stdDev: number;
            min: number;
            p50: number;
            p95: number;
            p99: number;
            max: number;
          };
        }
      >;
    }>(`${options.gatewayUrl}/metrics`);

    const summary = summarizeBenchmark(policy, records, durationMs);
    const gatewayLearning = metricsRes.policies[policy]?.learningOverheadUs;
    if (gatewayLearning && gatewayLearning.count > 0) {
      summary.learningOverheadUs = gatewayLearning;
    }

    const regret = evaluateRegret(
      policy,
      records,
      (stepIdx) =>
        toBackendModelSpecs(
          backendUrls,
          resolvePhaseForStep(baseScenario.phases, stepIdx),
        ),
      activeLinUcbConfig.rewardTauMs,
    );

    results.push({ summary, regret, records });
  }

  return {
    scenario: baseScenario.name,
    description: baseScenario.description,
    seed: options.seed,
    totalRequests,
    concurrency,
    timestamp: new Date().toISOString(),
    linucbConfig: activeLinUcbConfig,
    results,
  };
}

function formatComparisonTable(report: ScenarioRunReport): string {
  const lines: string[] = [];
  lines.push(`\n=== Scenario: ${report.scenario} (N=${report.totalRequests}, C=${report.concurrency}, seed=${report.seed}) ===`);
  lines.push(report.description);
  lines.push(
    "Policy             | RPS    | Err%  | p50(ms) | p95(ms) | p99(ms) | Mean(ms) | OptRate | CumRegret | Route(us)",
  );
  lines.push(
    "-------------------|--------|-------|---------|---------|---------|----------|---------|-----------|----------",
  );

  for (const { summary, regret } of report.results) {
    lines.push(
      [
        summary.policy.padEnd(18),
        summary.throughputRps.toFixed(1).padStart(6),
        (summary.errorRate * 100).toFixed(1).padStart(5),
        summary.latencyMs.p50.toFixed(1).padStart(7),
        summary.latencyMs.p95.toFixed(1).padStart(7),
        summary.latencyMs.p99.toFixed(1).padStart(7),
        summary.latencyMs.mean.toFixed(1).padStart(8),
        `${(regret.optimalActionRate * 100).toFixed(1)}%`.padStart(7),
        regret.cumulativeRewardRegret.toFixed(2).padStart(9),
        summary.routingOverheadUs.mean.toFixed(1).padStart(9),
      ].join(" | "),
    );
  }

  lines.push("\nBackend selection distribution:");
  for (const { summary } of report.results) {
    const dist = Object.entries(summary.backendDistribution)
      .map(([b, v]) => `${b.replace("http://localhost:", ":")}=${v.count}(${(v.share * 100).toFixed(0)}%)`)
      .join(", ");
    lines.push(`  ${summary.policy}: ${dist}`);
  }

  return lines.join("\n");
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runScenarioBenchmark(opts);

  console.log(formatComparisonTable(report));

  await fs.mkdir(opts.outDir, { recursive: true });
  const suffix = opts.tag ? `_${opts.tag}` : "";
  const jsonPath = path.join(opts.outDir, `${report.scenario}${suffix}.json`);
  const csvPath = path.join(opts.outDir, `${report.scenario}${suffix}.csv`);

  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2), "utf8");
  await fs.writeFile(
    csvPath,
    summariesToCsv(report.results.map((r) => r.summary)),
    "utf8",
  );
  console.log(`\nSaved results to ${jsonPath} and ${csvPath}`);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error("Benchmark failed:", err);
    process.exitCode = 1;
  });
}
