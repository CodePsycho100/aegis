import path from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

export interface BackendConfig {
  port: number;
  baseDelayMs: number;
  jitterMs: number;
  failRate: number;
  computeMultiplier: number;
  ioMultiplier: number;
  concurrencyPenaltyMs: number;
  spikeProb: number;
  spikeMs: number;
  down: boolean;
}

export function createBackendApp(initial: Partial<BackendConfig> = {}) {
  const app = express();
  app.use(express.json());

  const config: BackendConfig = {
    port: initial.port ?? Number(process.env.PORT ?? 4001),
    baseDelayMs: initial.baseDelayMs ?? Number(process.env.DELAY_MS ?? 100),
    jitterMs: initial.jitterMs ?? Number(process.env.JITTER_MS ?? 0),
    failRate: initial.failRate ?? Number(process.env.FAIL_RATE ?? 0),
    computeMultiplier:
      initial.computeMultiplier ?? Number(process.env.COMPUTE_MULTIPLIER ?? 1),
    ioMultiplier: initial.ioMultiplier ?? Number(process.env.IO_MULTIPLIER ?? 1),
    concurrencyPenaltyMs:
      initial.concurrencyPenaltyMs ?? Number(process.env.CONCURRENCY_PENALTY_MS ?? 0),
    spikeProb: initial.spikeProb ?? Number(process.env.SPIKE_PROB ?? 0),
    spikeMs: initial.spikeMs ?? Number(process.env.SPIKE_MS ?? 0),
    down: initial.down ?? process.env.DOWN === "true",
  };

  let inFlight = 0;

  app.get("/health", (_req, res) => {
    if (config.down) {
      res.status(503).json({
        status: "unhealthy",
        port: config.port,
      });
      return;
    }

    res.status(200).json({
      status: "healthy",
      port: config.port,
      inFlight,
    });
  });

  app.get("/admin/config", (_req, res) => {
    res.status(200).json({ ...config, inFlight });
  });

  app.post("/admin/config", (req, res) => {
    const body = (req.body ?? {}) as Partial<BackendConfig>;
    if (typeof body.baseDelayMs === "number" && body.baseDelayMs >= 0) {
      config.baseDelayMs = body.baseDelayMs;
    }
    if (typeof body.jitterMs === "number" && body.jitterMs >= 0) {
      config.jitterMs = body.jitterMs;
    }
    if (typeof body.failRate === "number" && body.failRate >= 0 && body.failRate <= 1) {
      config.failRate = body.failRate;
    }
    if (typeof body.computeMultiplier === "number" && body.computeMultiplier > 0) {
      config.computeMultiplier = body.computeMultiplier;
    }
    if (typeof body.ioMultiplier === "number" && body.ioMultiplier > 0) {
      config.ioMultiplier = body.ioMultiplier;
    }
    if (typeof body.concurrencyPenaltyMs === "number" && body.concurrencyPenaltyMs >= 0) {
      config.concurrencyPenaltyMs = body.concurrencyPenaltyMs;
    }
    if (typeof body.spikeProb === "number" && body.spikeProb >= 0 && body.spikeProb <= 1) {
      config.spikeProb = body.spikeProb;
    }
    if (typeof body.spikeMs === "number" && body.spikeMs >= 0) {
      config.spikeMs = body.spikeMs;
    }
    if (typeof body.down === "boolean") {
      config.down = body.down;
    }

    res.status(200).json({ ...config, inFlight });
  });

  app.get("/work", (req, res) => {
    if (config.down) {
      res.status(503).json({
        error: "Backend unavailable",
        port: config.port,
      });
      return;
    }

    const workloadType =
      req.query.type === "compute" || req.query.type === "io"
        ? req.query.type
        : "default";

    const parsedComplexity = Number(req.query.complexity ?? 0.5);
    const complexity = Number.isFinite(parsedComplexity)
      ? Math.min(Math.max(parsedComplexity, 0), 1)
      : 0.5;

    const typeFactor =
      workloadType === "compute"
        ? config.computeMultiplier
        : workloadType === "io"
          ? config.ioMultiplier
          : 1;
    const complexityFactor = 0.5 + complexity;

    const activeBefore = inFlight;
    inFlight++;

    const jitter = config.jitterMs > 0 ? (Math.random() * 2 - 1) * config.jitterMs : 0;
    const spike =
      config.spikeProb > 0 && Math.random() < config.spikeProb ? config.spikeMs : 0;
    const contention = activeBefore * config.concurrencyPenaltyMs;

    const effectiveDelayMs = Math.max(
      0,
      Math.round(config.baseDelayMs * typeFactor * complexityFactor + contention + jitter + spike),
    );

    const shouldFail = config.failRate > 0 && Math.random() < config.failRate;

    setTimeout(() => {
      inFlight = Math.max(0, inFlight - 1);

      if (config.down) {
        res.status(503).json({
          error: "Backend unavailable",
          port: config.port,
        });
        return;
      }

      if (shouldFail) {
        res.status(500).json({
          error: "Simulated backend failure",
          port: config.port,
          delayMs: effectiveDelayMs,
        });
        return;
      }

      res.status(200).json({
        message: "Work completed",
        port: config.port,
        delayMs: effectiveDelayMs,
        workloadType,
        complexity,
      });
    }, effectiveDelayMs);
  });

  return { app, config };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const { app, config } = createBackendApp();
  app.listen(config.port, () => {
    console.log(
      `Backend listening on port ${config.port}, delay=${config.baseDelayMs}ms`,
    );
  });
}
