import path from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";
import { LeastOutstandingRouter } from "../routing/leastOutstanding.js";
import { LinUcbRouter, DEFAULT_LINUCB_CONFIG } from "../routing/linucb.js";
import type { LinUcbHyperparameters } from "../routing/linucb.js";
import { DEFAULT_BACKENDS, RoundRobinRouter } from "../routing/roundRobin.js";

export function createGatewayApp(options: {
  port?: number;
  backends?: readonly string[];
  requestTimeoutMs?: number;
  linucbConfig?: Partial<LinUcbHyperparameters>;
} = {}) {
  const app = express();

  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const backends = options.backends ?? parseBackendsFromEnv();
  const timeoutMs =
    options.requestTimeoutMs ?? Number(process.env.REQUEST_TIMEOUT_MS ?? 10000);

  const roundRobin = new RoundRobinRouter(backends);
  const leastOutstanding = new LeastOutstandingRouter(backends);
  const linucb = new LinUcbRouter(backends, {
    ...DEFAULT_LINUCB_CONFIG,
    ...options.linucbConfig,
  });

  app.get("/health", (_req, res) => {
    res.json({ status: "healthy", service: "aegis-gateway", backends });
  });

  app.post("/admin/reset", (_req, res) => {
    roundRobin.reset();
    leastOutstanding.reset();
    linucb.reset();
    res.json({ status: "reset" });
  });

  app.get("/work", async (req, res) => {
    const policy = req.query.policy ?? "round-robin";
    if (
      policy !== "round-robin" &&
      policy !== "least-outstanding" &&
      policy !== "linucb"
    ) {
      res.status(400).json({ error: "Unknown routing policy" });
      return;
    }

    let backend: string;
    let onFinish:
      | ((o: { latencyMs: number; success: boolean; statusCode: number }) => void)
      | undefined;

    if (policy === "round-robin") {
      backend = roundRobin.selectBackend();
    } else if (policy === "least-outstanding") {
      const a = leastOutstanding.selectBackend();
      backend = a.url;
      onFinish = () => a.release();
    } else {
      const s = linucb.selectBackend();
      backend = s.url;
      onFinish = (o) => s.release(o);
    }

    res.setHeader("X-Aegis-Backend", backend);

    const start = process.hrtime.bigint();
    try {
      const response = await fetch(`${backend}/work`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.text();
      const latencyMs = Number(process.hrtime.bigint() - start) / 1_000_000;
      onFinish?.({ latencyMs, success: response.ok, statusCode: response.status });
      res.status(response.status).send(body);
    } catch {
      const latencyMs = Number(process.hrtime.bigint() - start) / 1_000_000;
      onFinish?.({ latencyMs, success: false, statusCode: 502 });
      res.status(502).json({ error: "Backend request failed", backend });
    }
  });

  return { app, port, backends };
}

function parseBackendsFromEnv(): string[] {
  const raw = process.env.BACKENDS;
  if (!raw || raw.trim().length === 0) return [...DEFAULT_BACKENDS];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const { app, port, backends } = createGatewayApp();
  app.listen(port, () => {
    console.log(`Aegis gateway on :${port}, backends=${backends.join(",")}`);
  });
}
