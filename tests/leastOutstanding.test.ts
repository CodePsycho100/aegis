import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LeastOutstandingRouter } from "../src/routing/leastOutstanding.js";

describe("LeastOutstandingRouter", () => {
  it("selects the backend with the fewest in-flight requests", () => {
    const router = new LeastOutstandingRouter([
      "http://b1",
      "http://b2",
      "http://b3",
    ]);

    const first = router.selectBackend();
    const second = router.selectBackend();
    const third = router.selectBackend();

    assert.equal(first.url, "http://b1");
    assert.equal(second.url, "http://b2");
    assert.equal(third.url, "http://b3");
    assert.deepEqual(router.getOutstanding(), [1, 1, 1]);

    second.release();
    assert.deepEqual(router.getOutstanding(), [1, 0, 1]);

    const fourth = router.selectBackend();
    assert.equal(fourth.url, "http://b2");
  });

  it("treats release() as idempotent so double release cannot go negative", () => {
    const router = new LeastOutstandingRouter(["http://b1", "http://b2"]);
    const lease = router.selectBackend();
    assert.deepEqual(router.getOutstanding(), [1, 0]);

    lease.release();
    lease.release();
    assert.deepEqual(router.getOutstanding(), [0, 0]);
  });
});
