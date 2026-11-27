import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RoundRobinRouter } from "../src/routing/roundRobin.js";

describe("RoundRobinRouter", () => {
  it("cycles through all backends in order", () => {
    const router = new RoundRobinRouter();

    const actual = Array.from(
      { length: 6 },
      () => router.selectBackend()
    );

    assert.deepEqual(actual, [
      "http://localhost:4001",
      "http://localhost:4002",
      "http://localhost:4003",
      "http://localhost:4001",
      "http://localhost:4002",
      "http://localhost:4003",
    ]);
  });

  it("continues cycling across repeated calls", () => {
    const router = new RoundRobinRouter();

    router.selectBackend();
    router.selectBackend();

    assert.equal(
      router.selectBackend(),
      "http://localhost:4003"
    );

    assert.equal(
      router.selectBackend(),
      "http://localhost:4001"
    );
  });
});