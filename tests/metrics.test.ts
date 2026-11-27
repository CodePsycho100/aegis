import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateRegret } from "../src/metrics/regret.js";
import { percentile, summarizeBenchmark } from "../src/metrics/stats.js";

describe("metrics and regret", () => {
  it("computes percentiles and benchmark summary", () => {
    const vals = [10, 20, 30, 40, 50];
    assert.equal(percentile(vals, 50), 30);
    assert.equal(percentile(vals, 0), 10);
    assert.equal(percentile(vals, 100), 50);

    const summary = summarizeBenchmark(
      "round-robin",
      [
        {
          index: 0,
          policy: "round-robin",
          workloadType: "default",
          complexity: 0.5,
          backend: "http://b1",
          statusCode: 200,
          latencyMs: 20,
          gatewayRoutingUs: 5,
          success: true,
        },
        {
          index: 1,
          policy: "round-robin",
          workloadType: "default",
          complexity: 0.5,
          backend: "http://b2",
          statusCode: 500,
          latencyMs: 100,
          gatewayRoutingUs: 7,
          success: false,
        },
      ],
      100,
    );

    assert.equal(summary.totalRequests, 2);
    assert.equal(summary.errorRate, 0.5);
    assert.equal(summary.throughputRps, 20);
  });

  it("evaluates cumulative regret against oracle backend specs", () => {
    const specs = [
      {
        url: "http://slow",
        baseDelayMs: 500,
        computeMultiplier: 1,
        ioMultiplier: 1,
        failRate: 0,
        down: false,
      },
      {
        url: "http://fast",
        baseDelayMs: 20,
        computeMultiplier: 1,
        ioMultiplier: 1,
        failRate: 0,
        down: false,
      },
    ];

    const report = evaluateRegret(
      "round-robin",
      [
        {
          index: 0,
          policy: "round-robin",
          workloadType: "default",
          complexity: 0.5,
          backend: "http://slow",
          statusCode: 200,
          latencyMs: 500,
          gatewayRoutingUs: 4,
          success: true,
        },
        {
          index: 1,
          policy: "round-robin",
          workloadType: "default",
          complexity: 0.5,
          backend: "http://fast",
          statusCode: 200,
          latencyMs: 20,
          gatewayRoutingUs: 4,
          success: true,
        },
      ],
      () => specs,
      1000,
      1,
    );

    assert.equal(report.optimalActionRate, 0.5);
    assert.ok(report.cumulativeRewardRegret > 0);
    assert.equal(report.checkpoints[0]?.oracleOptimalBackend, "http://fast");
  });
});
