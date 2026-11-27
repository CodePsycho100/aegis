# Aegis

**Adaptive API Gateway Using Contextual Bandits**

Aegis is a research-oriented TypeScript/Node.js API gateway investigating whether online contextual bandit routing (**LinUCB**) outperforms conventional load-balancing policies (**Round Robin** and **Least Outstanding Requests**) when backend speeds, workload affinities, contention, and failure states change over time.

**Central Research Question:**
> *Can contextual bandit-based routing outperform conventional routing policies when backend performance and workload distributions change, without introducing excessive latency or instability?*

---

## Architecture & Routing Policies

Clients send HTTP requests to Aegis on port `3000` (`GET /work?policy=...&type=default|compute|io&complexity=0..1`). Aegis routes each request to one of $K$ isolated backend servers (`4001`, `4002`, `4003`):

1. **Round Robin (`round-robin`)** — `src/routing/roundRobin.ts`
   Cycles deterministically through backends in $O(1)$ time with zero feedback awareness.
2. **Least Outstanding Requests (`least-outstanding`)** — `src/routing/leastOutstanding.ts`
   Tracks in-flight requests per backend at the gateway in $O(K)$ time and picks the minimum counter. Load-aware, but blind to request types, inherent backend speed differences when uncongested, and fast-failing backends.
3. **Contextual / Discounted LinUCB (`linucb`)** — `src/routing/linucb.ts`
   Models per-backend expected latency reward as a linear function of a 5-dimensional request + load context vector:
   $$x_{t,a} = [1,\; \mathbb{I}[\text{compute}],\; \mathbb{I}[\text{io}],\; \text{complexity},\; \min(\text{inFlight}_a / C_{\text{ref}}, 2)]^\top$$
   scoring arms via:
   $$p_{t,a} = \hat{\theta}_a^\top x_{t,a} + \alpha \sqrt{x_{t,a}^\top A_a^{-1} x_{t,a}}$$
   with Cholesky SPD solving (`src/ml/linalg.ts`), bounded latency reward $r_t = \frac{1}{1 + L_t / \tau}$ ($0$ on 5xx/timeout), and optional exponential discounting $\gamma \in (0, 1]$ for non-stationary shifts and failure recovery.

See [docs/MATH_AND_RESEARCH.md](docs/MATH_AND_RESEARCH.md) for the complete mathematical derivation, Oracle assumptions, and algorithmic trade-offs.

---

## Project Structure

```text
aegis/
├── src/
│   ├── backends/server.ts          # Configurable mock backend (/work, /health, /admin/config)
│   ├── gateway/server.ts           # Aegis gateway (/work, /health, /metrics, /admin/*)
│   ├── routing/
│   │   ├── types.ts                # Shared routing & context interfaces
│   │   ├── roundRobin.ts           # O(1) Round Robin router
│   │   ├── leastOutstanding.ts     # In-flight counter router
│   │   └── linucb.ts               # Disjoint + Discounted LinUCB router
│   ├── ml/linalg.ts                # Cholesky decomposition & SPD linear solver
│   ├── metrics/
│   │   ├── stats.ts                # p50/p95/p99, throughput, error rate, CSV export
│   │   ├── regret.ts               # Offline Oracle & cumulative regret evaluation
│   │   └── collector.ts            # Gateway routing/learning microsecond telemetry
│   ├── benchmark/
│   │   ├── scenarios.ts            # Seeded workloads & 10 controlled research scenarios
│   │   └── runner.ts               # Concurrent benchmark CLI & report generator
│   └── index.ts                    # Gateway entrypoint
├── experiments/
│   ├── run_local.sh                # Runs all 10 scenarios across all 3 policies
│   ├── alpha_sweep.sh              # Sweeps exploration parameter alpha
│   └── adaptation_sweep.sh         # Compares gamma=1.0 vs gamma=0.96 under shifts
├── tests/                          # Unit & integration tests (node:test via tsx)
├── docs/MATH_AND_RESEARCH.md       # Mathematical foundations & Oracle assumptions
├── Dockerfile
└── docker-compose.yml
```

---

## Getting Started

### Prerequisites
- Node.js 24+ (tested on `v24.20.0`)
- Docker & Docker Compose (optional, for containerized deployment)

### Install & Verify
```bash
npm install
npm run typecheck
npm test
```

### Run Manually (Local Terminals)
```bash
# Terminals 1–3: Start heterogeneous backends
PORT=4001 DELAY_MS=5000 npx tsx src/backends/server.ts
PORT=4002 DELAY_MS=200  npx tsx src/backends/server.ts
PORT=4003 DELAY_MS=2000 npx tsx src/backends/server.ts

# Terminal 4: Start gateway
npm run gateway
```

### Run via Docker Compose
```bash
docker compose up --build
```

---

## Reproducible Experiments

All benchmark workloads use a deterministic seeded PRNG (`--seed 42`) so every policy sees the exact same offered request stream.

```bash
# Run all 10 controlled scenarios (spawns local cluster & cleans up on exit)
bash experiments/run_local.sh

# Run a single scenario
bash experiments/run_local.sh workload-affinity

# Sweep exploration parameter alpha in {0.0, 0.1, 0.3, 0.5, 1.0, 2.0}
bash experiments/alpha_sweep.sh

# Compare standard LinUCB (gamma=1.0) vs Discounted LinUCB (gamma=0.96)
bash experiments/adaptation_sweep.sh
```

Results are exported to `results/<scenario>.json`, `results/<scenario>.csv`, and `results/summary_all.csv`.

---

## Key Empirical Findings (`seed=42`)

Representative measurements from `experiments/run_local.sh`, `experiments/alpha_sweep.sh`, and `experiments/adaptation_sweep.sh` (using default $\alpha = 0.35, \lambda = 0.35, \gamma = 0.985, \tau = 200\text{ ms}$):

- **Heterogeneous Static Backends (`250ms / 20ms / 100ms`, $N=180, C=8$):**
  LinUCB achieved **212.3 RPS** (`37.1ms` mean, `96.1%` optimal action rate, `9.21` cumulative regret), compared to Least Outstanding (**115.8 RPS**, `61.4ms` mean, `76.7%` optimal, `19.15` regret) and Round Robin (**58.2 RPS**, `132.0ms` mean, `33.3%` optimal, `46.12` regret).
- **Workload Affinity Shift (`io` $\to$ `compute`, $N=240, C=8$):**
  Because request type (`compute` vs `io`) is encoded in the context vector, LinUCB reached **160.7 RPS** (`47.0ms` mean, `81.7%` optimal, `18.56` regret), roughly doubling Least Outstanding (**83.1 RPS**, `91.9ms` mean, `45.8%` optimal) and Round Robin (**76.4 RPS**, `101.3ms` mean, `34.2%` optimal).
- **Crash & Recovery (`failure-recovery`, $N=270, C=6$):**
  Least Outstanding fell into a **fast-failure black hole** (returning 503s in `<1ms` freed slots immediately, drawing `76%` of requests and yielding a **30.4% error rate**). LinUCB assigned $r_t = 0$ to 5xx errors and dropped error rate to **4.8%** (`85.2%` optimal rate, `21.65` regret vs `76.55` for LOR and `59.96` for RR).
- **Noisy Latency ($N=200, C=8$):**
  LinUCB extracted the true mean ordering under overlapping $\pm 55\text{ ms}$ jitter (**137.5 RPS**, `88.0%` optimal, `4.63` regret) vs LOR (`53.0%` optimal, `12.97` regret) and RR (`33.5%` optimal, `21.85` regret).
- **Non-Stationary Adaptation ($\gamma = 1.0$ vs $\gamma = 0.96$):**
  In `sudden-shift`, un-discounted LinUCB ($\gamma = 1.0$) remained locked on the degraded backend (**59.2 RPS**, `47.1%` optimal, `60.64` regret), whereas Discounted LinUCB ($\gamma = 0.96$) re-adapted to **119.0 RPS** (`82.9%` optimal, `28.33` regret).
- **Exploration Overhead (`alpha_sweep.sh`, $N=120$):**
  Performance peaked at $\alpha = 0.1$ (**157.0 RPS**, `37.2ms` mean, `4.54` regret) and degraded monotonically as over-exploration grew ($\alpha = 2.0$: `73.2 RPS`, `78.9ms` mean, `17.76` regret).
- **Honest Negative / Trade-off Cases:**
  - *Homogeneous backends:* LinUCB adds ~`38–94 µs` of gateway routing computation per request vs `1–4 µs` for Round Robin without any asymptotic throughput advantage.
  - *Concurrent saturation ($N=200, C=16$):* Least Outstanding (**167.3 RPS**, `91.5ms` mean, `104.9ms` p95) outperformed LinUCB (**146.1 RPS**, `105.8ms` mean, `249.9ms` p95) because synchronous in-flight counter increments react instantaneously (`0 ms` feedback delay), whereas LinUCB must wait for delayed request completions before updating its contention weight.
