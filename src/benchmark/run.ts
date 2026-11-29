/**
 * Concurrent benchmark: fires requests at the Aegis gateway under three
 * controlled scenarios and prints a comparison table.
 *
 * Usage:  npx tsx src/benchmark/run.ts [scenario]
 *         scenario = heterogeneous | sudden-shift | failure-recovery | all (default)
 */

const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:3000";
const POLICIES = ["round-robin", "least-outstanding", "linucb"] as const;

// ── Scenarios ────────────────────────────────────────────────────────

interface Phase {
  startAtRequest: number;
  backends: Record<string, unknown>[];
}

interface Scenario {
  name: string;
  description: string;
  requests: number;
  concurrency: number;
  phases: Phase[];
}

const SCENARIOS: Record<string, Scenario> = {
  heterogeneous: {
    name: "heterogeneous",
    description: "Fixed asymmetric latencies: A=250ms, B=20ms, C=100ms",
    requests: 180,
    concurrency: 8,
    phases: [
      { startAtRequest: 0, backends: [
        { baseDelayMs: 250, down: false },
        { baseDelayMs: 20, down: false },
        { baseDelayMs: 100, down: false },
      ]},
    ],
  },
  "sudden-shift": {
    name: "sudden-shift",
    description: "Mid-run: B degrades (20→220ms), A improves (180→20ms)",
    requests: 240,
    concurrency: 8,
    phases: [
      { startAtRequest: 0, backends: [
        { baseDelayMs: 180, down: false },
        { baseDelayMs: 20, down: false },
        { baseDelayMs: 110, down: false },
      ]},
      { startAtRequest: 120, backends: [
        { baseDelayMs: 20, down: false },
        { baseDelayMs: 220, down: false },
        { baseDelayMs: 110, down: false },
      ]},
    ],
  },
  "failure-recovery": {
    name: "failure-recovery",
    description: "B crashes at req 90 (503), recovers at req 180",
    requests: 270,
    concurrency: 6,
    phases: [
      { startAtRequest: 0, backends: [
        { baseDelayMs: 140, down: false },
        { baseDelayMs: 20, down: false },
        { baseDelayMs: 80, down: false },
      ]},
      { startAtRequest: 90, backends: [
        { baseDelayMs: 140, down: false },
        { baseDelayMs: 20, down: true },
        { baseDelayMs: 80, down: false },
      ]},
      { startAtRequest: 180, backends: [
        { baseDelayMs: 140, down: false },
        { baseDelayMs: 20, down: false },
        { baseDelayMs: 80, down: false },
      ]},
    ],
  },
};

// ── Helpers ──────────────────────────────────────────────────────────

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo]! * (1 - (rank - lo)) + sorted[hi]! * (rank - lo);
}

async function configBackend(url: string, cfg: Record<string, unknown>) {
  await fetch(`${url}/admin/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cfg),
  });
}

async function applyPhase(backendUrls: readonly string[], phase: Phase) {
  await Promise.all(
    backendUrls.map((url, i) =>
      configBackend(url, phase.backends[i] ?? phase.backends[phase.backends.length - 1]!),
    ),
  );
}

// ── Benchmark Core ───────────────────────────────────────────────────

interface Record_ {
  backend: string;
  latencyMs: number;
  success: boolean;
}

async function runPolicy(
  policy: string,
  scenario: Scenario,
  backendUrls: readonly string[],
): Promise<{ records: Record_[]; durationMs: number }> {
  await fetch(`${GATEWAY}/admin/reset`, { method: "POST" });
  await applyPhase(backendUrls, scenario.phases[0]!);

  const total = scenario.requests;
  const records = new Array<Record_>(total);
  let cursor = 0;
  const phasesApplied = new Set<number>([0]);

  const wallStart = process.hrtime.bigint();

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= total) return;

      // Apply phase transition exactly once
      for (const phase of scenario.phases) {
        if (idx >= phase.startAtRequest && !phasesApplied.has(phase.startAtRequest)) {
          phasesApplied.add(phase.startAtRequest);
          await applyPhase(backendUrls, phase);
        }
      }

      const start = process.hrtime.bigint();
      try {
        const res = await fetch(`${GATEWAY}/work?policy=${policy}`);
        await res.text();
        records[idx] = {
          backend: res.headers.get("x-aegis-backend") ?? "unknown",
          latencyMs: Number(process.hrtime.bigint() - start) / 1_000_000,
          success: res.ok,
        };
      } catch {
        records[idx] = {
          backend: "error",
          latencyMs: Number(process.hrtime.bigint() - start) / 1_000_000,
          success: false,
        };
      }
    }
  }

  const workers = Math.min(scenario.concurrency, total);
  await Promise.all(Array.from({ length: workers }, () => worker()));

  const durationMs = Number(process.hrtime.bigint() - wallStart) / 1_000_000;
  return { records, durationMs };
}

// ── Output ───────────────────────────────────────────────────────────

function label(url: string): string {
  const port = url.match(/:(\d+)/)?.[1] ?? url;
  return ({ "4001": "A", "4002": "B", "4003": "C" } as Record<string, string>)[port] ?? port;
}

function printScenario(scenario: Scenario, results: { policy: string; records: Record_[]; durationMs: number }[]) {
  console.log(`\n=== ${scenario.name} (N=${scenario.requests}, C=${scenario.concurrency}) ===`);
  console.log(scenario.description);
  console.log(
    "Policy              |   RPS |   p50 |   p95 |   p99 |  Err% | Distribution",
  );
  console.log(
    "--------------------|-------|-------|-------|-------|-------|-------------",
  );

  for (const { policy, records, durationMs } of results) {
    const latencies = records.map((r) => r.latencyMs).sort((a, b) => a - b);
    const errors = records.filter((r) => !r.success).length;
    const rps = (records.length / durationMs) * 1000;

    const counts = new Map<string, number>();
    for (const r of records) {
      const lbl = label(r.backend);
      counts.set(lbl, (counts.get(lbl) ?? 0) + 1);
    }
    const dist = [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, v]) => `${k}:${Math.round((v / records.length) * 100)}%`)
      .join(" ");

    console.log(
      [
        policy.padEnd(19),
        rps.toFixed(0).padStart(5),
        `${percentile(latencies, 50).toFixed(0)}ms`.padStart(5),
        `${percentile(latencies, 95).toFixed(0)}ms`.padStart(5),
        `${percentile(latencies, 99).toFixed(0)}ms`.padStart(5),
        `${((errors / records.length) * 100).toFixed(1)}%`.padStart(5),
        dist,
      ].join(" | "),
    );
  }
}

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
  const arg = process.argv[2] ?? "all";
  const scenarioNames =
    arg === "all" ? Object.keys(SCENARIOS) : [arg];

  const health = await fetch(`${GATEWAY}/health`).then((r) => r.json()) as {
    backends: string[];
  };
  const backendUrls = health.backends;
  console.log(`Gateway: ${GATEWAY}, Backends: ${backendUrls.join(", ")}`);

  for (const name of scenarioNames) {
    const scenario = SCENARIOS[name];
    if (!scenario) {
      console.error(`Unknown scenario: ${name}`);
      continue;
    }

    const results: { policy: string; records: Record_[]; durationMs: number }[] = [];
    for (const policy of POLICIES) {
      const { records, durationMs } = await runPolicy(policy, scenario, backendUrls);
      results.push({ policy, records, durationMs });
    }

    printScenario(scenario, results);
  }
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exitCode = 1;
});
