import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  choleskyDecompose,
  dot,
  identityMatrix,
  solveSPD,
  solveWithCholesky,
} from "../src/ml/linalg.js";

describe("linalg", () => {
  it("computes dot products accurately", () => {
    assert.equal(dot([1, 2, 3], [4, -5, 6]), 12);
  });

  it("solves symmetric positive-definite linear systems via Cholesky", () => {
    const A = [
      [4, 1, 1],
      [1, 3, 0],
      [1, 0, 2],
    ];
    const xTrue = [2, -1, 3];
    const b = [
      4 * 2 + 1 * -1 + 1 * 3,
      1 * 2 + 3 * -1 + 0 * 3,
      1 * 2 + 0 * -1 + 2 * 3,
    ];

    const lower = choleskyDecompose(A);
    const xSolved = solveWithCholesky(lower, b);

    for (let i = 0; i < xTrue.length; i++) {
      assert.ok(Math.abs(xSolved[i]! - xTrue[i]!) < 1e-9);
    }

    const xDirect = solveSPD(identityMatrix(3, 2), [4, 6, -8]);
    const expectedDirect = [2, 3, -4];
    for (let i = 0; i < expectedDirect.length; i++) {
      assert.ok(Math.abs(xDirect[i]! - expectedDirect[i]!) < 1e-12);
    }
  });
});
