import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeLatencyReward, LinUcbRouter } from "../src/routing/linucb.js";

describe("LinUcbRouter", () => {
  it("computes bounded latency rewards in (0, 1] and 0 on failure", () => {
    assert.equal(
      computeLatencyReward({ latencyMs: 100, success: false, statusCode: 503 }, 1000),
      0,
    );
    assert.equal(
      computeLatencyReward({ latencyMs: 100, success: true, statusCode: 500 }, 1000),
      0,
    );
    const fast = computeLatencyReward({ latencyMs: 50, success: true, statusCode: 200 }, 1000);
    const slow = computeLatencyReward({ latencyMs: 2000, success: true, statusCode: 200 }, 1000);
    assert.ok(fast > slow);
    assert.ok(fast <= 1 && slow > 0);
  });

  it("learns to prefer the fastest backend", () => {
    const backends = ["http://slow", "http://fast"];
    const router = new LinUcbRouter(backends, {
      alpha: 0.35,
      lambda: 0.35,
      discountFactor: 1.0,
      rewardTauMs: 200,
    });

    for (let step = 0; step < 40; step++) {
      const sel = router.selectBackend();
      const latencyMs = sel.index === 1 ? 20 : 250;
      sel.release({ latencyMs, success: true, statusCode: 200 });
    }

    router.updateConfig({ alpha: 0 });
    const choice = router.selectBackend();
    choice.release({ latencyMs: 20, success: true, statusCode: 200 });
    assert.equal(choice.url, "http://fast");
  });

  it("adapts after a sudden performance inversion when discountFactor < 1", () => {
    const backends = ["http://a", "http://b"];
    const router = new LinUcbRouter(backends, {
      alpha: 0.65,
      lambda: 0.5,
      discountFactor: 0.92,
      rewardTauMs: 500,
    });

    // Phase 1: backend b is much faster than a
    for (let i = 0; i < 40; i++) {
      const sel = router.selectBackend();
      const latencyMs = sel.index === 1 ? 20 : 400;
      sel.release({ latencyMs, success: true, statusCode: 200 });
    }

    // Phase 2: backend b degrades severely, backend a becomes fast
    for (let i = 0; i < 80; i++) {
      const sel = router.selectBackend();
      const latencyMs = sel.index === 0 ? 20 : 600;
      sel.release({ latencyMs, success: true, statusCode: 200 });
    }

    router.updateConfig({ alpha: 0 });
    const finalSel = router.selectBackend();
    finalSel.release({ latencyMs: 20, success: true, statusCode: 200 });
    assert.equal(finalSel.url, "http://a");
  });
});
