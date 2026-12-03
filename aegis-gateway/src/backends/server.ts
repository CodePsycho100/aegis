import path from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

export interface BackendConfig {
  port: number;
  baseDelayMs: number;
  down: boolean;
}

export function createBackendApp(initial: Partial<BackendConfig> = {}) {
  const app = express();
  app.use(express.json());

  const config: BackendConfig = {
    port: initial.port ?? Number(process.env.PORT ?? 4001),
    baseDelayMs: initial.baseDelayMs ?? Number(process.env.DELAY_MS ?? 100),
    down: initial.down ?? process.env.DOWN === "true",
  };

  let inFlight = 0;

  app.get("/health", (_req, res) => {
    if (config.down) {
      res.status(503).json({ status: "unhealthy", port: config.port });
      return;
    }
    res.status(200).json({ status: "healthy", port: config.port, inFlight });
  });

  app.get("/admin/config", (_req, res) => {
    res.status(200).json({ ...config, inFlight });
  });

  app.post("/admin/config", (req, res) => {
    const body = (req.body ?? {}) as Partial<BackendConfig>;
    if (typeof body.baseDelayMs === "number" && body.baseDelayMs >= 0) {
      config.baseDelayMs = body.baseDelayMs;
    }
    if (typeof body.down === "boolean") {
      config.down = body.down;
    }
    res.status(200).json({ ...config, inFlight });
  });

  app.get("/work", (_req, res) => {
    if (config.down) {
      res.status(503).json({ error: "Backend unavailable", port: config.port });
      return;
    }

    inFlight++;
    const delayMs = config.baseDelayMs;

    setTimeout(() => {
      inFlight = Math.max(0, inFlight - 1);

      if (config.down) {
        res.status(503).json({ error: "Backend unavailable", port: config.port });
        return;
      }

      res.status(200).json({
        message: "Work completed",
        port: config.port,
        delayMs,
      });
    }, delayMs);
  });

  return { app, config };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const { app, config } = createBackendApp();
  app.listen(config.port, () => {
    console.log(`Backend listening on port ${config.port}, delay=${config.baseDelayMs}ms`);
  });
}
