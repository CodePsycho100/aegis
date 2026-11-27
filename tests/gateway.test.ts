import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createBackendApp } from "../src/backends/server.js";
import { createGatewayApp } from "../src/gateway/server.js";

function listenAsync(app: ReturnType<typeof createBackendApp>["app"] | ReturnType<typeof createGatewayApp>["app"]): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeAsync(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("Gateway integration", () => {
  const servers: Server[] = [];
  let gatewayUrl = "";

  before(async () => {
    const b1 = await listenAsync(createBackendApp({ baseDelayMs: 60 }).app);
    const b2 = await listenAsync(createBackendApp({ baseDelayMs: 10 }).app);
    const b3 = await listenAsync(createBackendApp({ baseDelayMs: 40 }).app);
    servers.push(b1.server, b2.server, b3.server);

    const gw = await listenAsync(
      createGatewayApp({
        backends: [b1.url, b2.url, b3.url],
        linucbConfig: { alpha: 0.3, discountFactor: 0.98, rewardTauMs: 100 },
      }).app,
    );
    servers.push(gw.server);
    gatewayUrl = gw.url;
  });

  after(async () => {
    await Promise.all(servers.map((s) => closeAsync(s)));
  });

  it("routes requests across all three policies and exposes metrics", async () => {
    for (const policy of ["round-robin", "least-outstanding", "linucb"]) {
      const res = await fetch(`${gatewayUrl}/work?policy=${policy}&type=compute&complexity=0.5`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-aegis-policy"), policy);
      assert.ok(res.headers.get("x-aegis-backend"));
    }

    const badRes = await fetch(`${gatewayUrl}/work?policy=invalid`);
    assert.equal(badRes.status, 400);

    const metricsRes = await fetch(`${gatewayUrl}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metrics = (await metricsRes.json()) as {
      policies: Record<string, { requests: number }>;
    };
    assert.equal(metrics.policies["round-robin"]?.requests, 1);
    assert.equal(metrics.policies["least-outstanding"]?.requests, 1);
    assert.equal(metrics.policies["linucb"]?.requests, 1);
  });
});
