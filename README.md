# Aegis

**Adaptive API Gateway Using Contextual Bandits (LinUCB)**

Aegis is a lightweight research-oriented API gateway built in TypeScript and Node.js. It investigates whether an online contextual bandit (**LinUCB**) can route HTTP requests more effectively than conventional load-balancing algorithms (**Round Robin** and **Least Outstanding Requests**) when backend speeds, workloads, and failure states change over time.

> **Core Research Question:** Can online contextual bandit routing outperform conventional load balancers under heterogeneous and non-stationary backend conditions, without adding excessive routing latency or instability?

---

## 1. System Architecture & Data Flow

Clients never talk to backend servers directly. Every request enters the **Aegis Gateway** (`:3000`), which selects a backend (`:4001`, `:4002`, `:4003`), forwards the call, measures the exact round-trip outcome, and feeds that outcome back into the active routing policy.

```mermaid
flowchart LR
    C["Client / Benchmark Runner"] -->|"GET /work?policy=..."| GW["Aegis Gateway (:3000)"]

    subgraph Routers ["Routing Policies"]
        RR["Round Robin (O(1))"]
        LO["Least Outstanding (O(K))"]
        LU["LinUCB (Cholesky 2x2)"]
    end

    GW --> Routers
    Routers -->|"Selected URL"| GW

    GW -->|"fetch /work"| B1["Backend A (:4001)"]
    GW -->|"fetch /work"| B2["Backend B (:4002)"]
    GW -->|"fetch /work"| B3["Backend C (:4003)"]

    B1 -->|"status + latencyMs"| GW
    B2 -->|"status + latencyMs"| GW
    B3 -->|"status + latencyMs"| GW

    GW -->|"onFinish(outcome)"| Routers
    GW -->|"HTTP response + X-Aegis-Backend"| C
```

---

## 2. Request & Feedback Lifecycle

Because Node.js handles requests asynchronously, multiple requests overlap in flight. Aegis snapshots the chosen arm and context at **dispatch time**, and applies the learning update (or releases the in-flight slot) at **completion time** inside the `try / catch` block.

```mermaid
sequenceDiagram
    participant Client
    participant Gateway as "Gateway (/work)"
    participant Router as "LinUcbRouter"
    participant Backend as "Selected Backend"

    Client->>Gateway: GET /work?policy=linucb
    Gateway->>Router: selectBackend()
    Note over Router: Build context x = [1, inFlight/10]<br/>Score arms: theta^T x + alpha*sqrt(x^T A^-1 x)<br/>Increment outstanding[chosen]
    Router-->>Gateway: { url, release(outcome) }

    Gateway->>Gateway: start = process.hrtime.bigint()
    Gateway->>Backend: fetch(url + "/work", timeout=10s)

    alt Backend responds (2xx or 5xx)
        Backend-->>Gateway: HTTP status + body
        Gateway->>Gateway: latencyMs = (now - start) / 1e6
        Gateway->>Router: release({ latencyMs, success: response.ok, statusCode })
        Note over Router: Decrement outstanding[chosen]<br/>Discount all arms (gamma)<br/>Update A and b for chosen arm
        Gateway-->>Client: Forward status + body
    else Network error or timeout
        Backend--xGateway: Connection refused / TimeoutError
        Gateway->>Gateway: latencyMs = (now - start) / 1e6
        Gateway->>Router: release({ latencyMs, success: false, statusCode: 502 })
        Note over Router: Decrement outstanding[chosen]<br/>Reward = 0 (penalize failed arm)
        Gateway-->>Client: HTTP 502 Bad Gateway
    end
```

---

## 3. Server & Router Logic

### A. Configurable Mock Backends ([src/backends/server.ts](file:///home/anik/Desktop/Projects/CV-1%20Projects/Aegis/src/backends/server.ts))
Each backend is an independent Express process simulating asynchronous I/O latency via non-blocking `setTimeout`:
- **`GET /health`**: Returns `200` when healthy, or `503` when `config.down === true`.
- **`GET /work`**: Increments `inFlight`, waits `config.baseDelayMs`, decrements `inFlight`, and responds with `200` (or `503` if `down` is set).
- **`GET /admin/config` & `POST /admin/config`**: Allows the benchmark script to mutate `baseDelayMs` or `down` **live mid-experiment** without restarting server processes.

### B. Aegis Gateway ([src/gateway/server.ts](file:///home/anik/Desktop/Projects/CV-1%20Projects/Aegis/src/gateway/server.ts))
- **`GET /health`**: Reports gateway health and configured backend URLs (`BACKENDS` env var or `4001..4003` defaults).
- **`POST /admin/reset`**: Resets all three routers cleanly between benchmark runs.
- **`GET /work?policy=...`**: Validates the policy, invokes the selected router, forwards the request with `AbortSignal.timeout(timeoutMs)`, and guarantees the `onFinish` callback fires in both `try` and `catch` so in-flight counters never leak.

### C. Routing Policies Compared

| Policy | File | Selection Logic | Complexity | Blind Spot |
|---|---|---|---|---|
| **Round Robin** | [roundRobin.ts](file:///home/anik/Desktop/Projects/CV-1%20Projects/Aegis/src/routing/roundRobin.ts) | Rotating index `(i + 1) % K` | $O(1)$ | Ignores backend speed, load, and crashes completely. |
| **Least Outstanding** | [leastOutstanding.ts](file:///home/anik/Desktop/Projects/CV-1%20Projects/Aegis/src/routing/leastOutstanding.ts) | Picks `argmin(outstanding[i])` | $O(K)$ | **Fast-failure black hole:** a `503` crash returns in `<1 ms`, freeing the slot immediately and attracting more traffic. |
| **LinUCB (Discounted)** | [linucb.ts](file:///home/anik/Desktop/Projects/CV-1%20Projects/Aegis/src/routing/linucb.ts) | Maximizes $\hat{\theta}_a^\top x_{t,a} + \alpha \sqrt{x_{t,a}^\top A_a^{-1} x_{t,a}}$ | $O(K \cdot d^3)$ ($d=2$) | Needs brief cold-start exploration; adapts to shifts at a rate governed by $\gamma$. |

---

## 4. Why TypeScript Runs the ML Inline

Running LinUCB in TypeScript inside the gateway process is a deliberate systems choice:
1. **Hot-path latency:** Every incoming request requires a routing decision in microseconds. Calling a separate Python microservice over HTTP would add a network round-trip *just to decide where to send the request*.
2. **Tiny matrix dimension ($d = 2$):** NumPy shines on large matrices. For a $2 \times 2$ Cholesky solve ([src/ml/linalg.ts](file:///home/anik/Desktop/Projects/CV-1%20Projects/Aegis/src/ml/linalg.ts)), a direct TypeScript loop runs in microseconds with zero serialization or IPC overhead.

---

## 5. Project Structure

```text
aegis/
├── src/
│   ├── backends/server.ts          # Mock backend (/work, /health, /admin/config)
│   ├── gateway/server.ts           # Aegis gateway (/work, /health, /admin/reset)
│   ├── routing/
│   │   ├── roundRobin.ts           # O(1) Round Robin baseline
│   │   ├── leastOutstanding.ts     # In-flight counter baseline
│   │   └── linucb.ts               # Disjoint + Discounted LinUCB router
│   ├── ml/linalg.ts                # Cholesky decomposition & SPD linear solver
│   └── benchmark/run.ts            # Concurrent 3-scenario benchmark CLI
├── experiments/run_experiments.sh  # Spawns cluster & runs benchmark
├── docs/MATH_AND_RESEARCH.md       # Mathematical derivation & engineering details
├── tests/                          # Unit tests (linalg, linucb, roundRobin)
├── Dockerfile
└── docker-compose.yml
```

---

## 6. Quickstart & Reproducible Experiments

```bash
# Install dependencies and verify TypeScript + unit tests
npm install
npm run typecheck
npm test

# Run all 3 benchmark scenarios locally (auto-starts 3 backends + gateway)
bash experiments/run_experiments.sh

# Or run a single scenario: heterogeneous | sudden-shift | failure-recovery
bash experiments/run_experiments.sh failure-recovery

# Or run the containerized multi-service environment
docker compose up --build
```

---

## 7. Observed Benchmark Results

Measured via `bash experiments/run_experiments.sh` (`alpha = 0.35`, `lambda = 0.35`, `discountFactor = 0.985`, `rewardTauMs = 200`):

| Scenario | Policy | RPS | p50 | p95 | Err% | Traffic Share (`A / B / C`) |
|---|---|---|---|---|---|---|
| **Heterogeneous** (`A=250ms, B=20ms, C=100ms`, $N=180, C=8$) | Round Robin | 57 | 109ms | 263ms | 0.0% | `33% / 33% / 33%` |
| | Least Outstanding | 137 | 27ms | 260ms | 0.0% | `8% / 78% / 13%` |
| | **LinUCB** | **199** | **32ms** | **39ms** | **0.0%** | `3% / 96% / 1%` |
| **Sudden Shift** (`B: 20→220ms`, `A: 180→20ms` at req 120, $N=240, C=8$) | Round Robin | 66 | 117ms | 227ms | 0.0% | `33% / 33% / 33%` |
| | Least Outstanding | 123 | 28ms | 226ms | 0.0% | `44% / 44% / 13%` |
| | LinUCB | 98 | 29ms | 228ms | 0.0% | `30% / 70% / 0%` |
| **Failure & Recovery** (`B` crashes with `503` at req 90–179, $N=270, C=6$) | Round Robin | 70 | 86ms | 148ms | 11.1% | `33% / 33% / 33%` |
| | Least Outstanding | 142 | 26ms | 146ms | **31.1%** | `10% / 75% / 16%` |
| | **LinUCB** | 92 | 86ms | **90ms** | **6.3%** | `1% / 36% / 63%` |

- **Heterogeneous:** LinUCB concentrates `96%` of requests on the fastest backend (`B`), cutting p95 latency from `260–263 ms` down to **`39 ms`** and reaching **199 RPS** (3.5x Round Robin).
- **Failure & Recovery:** Least Outstanding suffers **31.1% errors** because fast `503` failures free slots immediately; LinUCB assigns `reward = 0` to `503`s and drops the error rate to **6.3%**.
- **Sudden Shift:** Least Outstanding reacts instantaneously to queue depth, whereas LinUCB pays a short adaptation lag while discounting its prior observations. See [docs/MATH_AND_RESEARCH.md](file:///home/anik/Desktop/Projects/CV-1%20Projects/Aegis/docs/MATH_AND_RESEARCH.md) for the mathematical explanation.
