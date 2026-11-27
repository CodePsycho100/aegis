import path from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";
import { MetricsCollector } from "../metrics/collector.js";
import { LeastOutstandingRouter } from "../routing/leastOutstanding.js";
import { DEFAULT_LINUCB_CONFIG, LinUcbRouter } from "../routing/linucb.js";
import { DEFAULT_BACKENDS, RoundRobinRouter } from "../routing/roundRobin.js";
import type {
  LinUcbHyperparameters,
  RequestContext,
  RoutingPolicy,
  WorkloadType,
} from "../routing/types.js";

export interface GatewayOptions {
  port?: number;
  backends?: readonly string[];
  requestTimeoutMs?: number;
  linucbConfig?: Partial<LinUcbHyperparameters>;
}

export function parseBackendsFromEnv(): string[] {
  const raw = process.env.BACKENDS;
  if (!raw || raw.trim().length === 0) {
    return [...DEFAULT_BACKENDS];
  }
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseLinUcbEnvConfig(): Partial<LinUcbHyperparameters> {
  const cfg: Partial<LinUcbHyperparameters> = {};
  if (process.env.LINUCB_ALPHA !== undefined) {
    cfg.alpha = Number(process.env.LINUCB_ALPHA);
  }
  if (process.env.LINUCB_LAMBDA !== undefined) {
    cfg.lambda = Number(process.env.LINUCB_LAMBDA);
  }
  if (process.env.LINUCB_DISCOUNT !== undefined) {
    cfg.discountFactor = Number(process.env.LINUCB_DISCOUNT);
  }
  if (process.env.LINUCB_REWARD_TAU_MS !== undefined) {
    cfg.rewardTauMs = Number(process.env.LINUCB_REWARD_TAU_MS);
  }
  if (process.env.LINUCB_CONCURRENCY_SCALE !== undefined) {
    cfg.concurrencyScale = Number(process.env.LINUCB_CONCURRENCY_SCALE);
  }
  return cfg;
}

function parseRequestContext(query: Record<string, unknown>): RequestContext {
  const rawType = query.type;
  const workloadType: WorkloadType =
    rawType === "compute" || rawType === "io" ? rawType : "default";

  const rawComplexity = Number(query.complexity ?? 0.5);
  const complexity = Number.isFinite(rawComplexity)
    ? Math.min(Math.max(rawComplexity, 0), 1)
    : 0.5;

  return { workloadType, complexity };
}

export function createGatewayApp(options: GatewayOptions = {}) {
  const app = express();
  app.use(express.json());

  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const backends = options.backends ?? parseBackendsFromEnv();
  const requestTimeoutMs =
    options.requestTimeoutMs ?? Number(process.env.REQUEST_TIMEOUT_MS ?? 10000);

  const roundRobin = new RoundRobinRouter(backends);
  const leastOutstanding = new LeastOutstandingRouter(backends);
  const linucb = new LinUcbRouter(backends, {
    ...DEFAULT_LINUCB_CONFIG,
    ...parseLinUcbEnvConfig(),
    ...options.linucbConfig,
  });
  const metrics = new MetricsCollector();

  app.get("/health", (_req, res) => {
    res.status(200).json({
      status: "healthy",
      service: "aegis-gateway",
      backends,
    });
  });

  app.get("/metrics", (_req, res) => {
    res.status(200).json({
      backends,
      policies: metrics.getSnapshot(),
      leastOutstanding: leastOutstanding.getOutstanding(),
      linucb: {
        config: linucb.getConfig(),
        outstanding: linucb.getOutstanding(),
        arms: linucb.getSnapshots(),
      },
    });
  });

  app.post("/admin/reset", (_req, res) => {
    roundRobin.reset();
    leastOutstanding.reset();
    linucb.reset();
    metrics.reset();
    res.status(200).json({ status: "reset" });
  });

  app.post("/admin/config", (req, res) => {
    const body = (req.body ?? {}) as Partial<LinUcbHyperparameters>;
    try {
      linucb.updateConfig(body);
      res.status(200).json({ linucb: linucb.getConfig() });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : "Invalid configuration",
      });
    }
  });

  app.get("/work", async (req, res) => {
    const rawPolicy = req.query.policy ?? "round-robin";
    if (
      rawPolicy !== "round-robin" &&
      rawPolicy !== "least-outstanding" &&
      rawPolicy !== "linucb"
    ) {
      res.status(400).json({ error: "Unknown routing policy" });
      return;
    }

    const policy: RoutingPolicy = rawPolicy;
    const context = parseRequestContext(req.query as Record<string, unknown>);

    let backend: string;
    let routingTimeUs = 0;
    let onFinish:
      | ((outcome: { latencyMs: number; success: boolean; statusCode: number }) => number | undefined)
      | undefined;

    if (policy === "round-robin") {
      const startNs = process.hrtime.bigint();
      backend = roundRobin.selectBackend();
      routingTimeUs = Number(process.hrtime.bigint() - startNs) / 1000;
    } else if (policy === "least-outstanding") {
      const startNs = process.hrtime.bigint();
      const assignment = leastOutstanding.selectBackend();
      routingTimeUs = Number(process.hrtime.bigint() - startNs) / 1000;
      backend = assignment.url;
      onFinish = () => {
        assignment.release();
        return undefined;
      };
    } else {
      const selection = linucb.selectBackend(context);
      backend = selection.url;
      routingTimeUs = selection.routingTimeUs;
      onFinish = (outcome) => selection.release(outcome);
    }

    metrics.recordSelection(policy, backend, routingTimeUs);

    res.setHeader("X-Aegis-Policy", policy);
    res.setHeader("X-Aegis-Backend", backend);
    res.setHeader("X-Aegis-Routing-Us", routingTimeUs.toFixed(2));

    const forwardStartNs = process.hrtime.bigint();
    let statusCode = 502;
    let success = false;

    const targetUrl = new URL("/work", backend);
    targetUrl.searchParams.set("type", context.workloadType);
    targetUrl.searchParams.set("complexity", String(context.complexity));

    try {
      const response = await fetch(targetUrl, {
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      statusCode = response.status;
      success = response.ok;

      const body = await response.text();
      res.status(response.status).send(body);
    } catch {
      statusCode = 502;
      success = false;
      res.status(502).json({
        error: "Backend request failed",
        backend,
      });
    } finally {
      const latencyMs = Number(process.hrtime.bigint() - forwardStartNs) / 1_000_000;
      const learningTimeUs = onFinish?.({ latencyMs, success, statusCode });
      metrics.recordCompletion(policy, success, learningTimeUs);
    }
  });

  return {
    app,
    port,
    backends,
    routers: { roundRobin, leastOutstanding, linucb },
    metrics,
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const { app, port, backends } = createGatewayApp();
  app.listen(port, () => {
    console.log(
      `Aegis gateway listening on port ${port}, backends=${backends.join(",")}`,
    );
  });
}
