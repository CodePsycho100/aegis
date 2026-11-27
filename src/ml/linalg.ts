/**
 * Lightweight dense linear algebra helpers for small-dimensional contextual bandits.
 *
 * We use Cholesky factorization (A = L * L^T) to solve A * z = v for symmetric
 * positive-definite (SPD) regularized design matrices A = lambda*I + sum x x^T.
 * For d <= 10, direct Cholesky solving avoids numerical drift from repeated
 * Sherman-Morrison updates and naturally supports exponential discounting.
 */

export function zerosVector(dim: number): number[] {
  return new Array<number>(dim).fill(0);
}

export function identityMatrix(dim: number, scale = 1): number[][] {
  const mat: number[][] = [];
  for (let i = 0; i < dim; i++) {
    const row = new Array<number>(dim).fill(0);
    row[i] = scale;
    mat.push(row);
  }
  return mat;
}

export function dot(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

/**
 * Computes the lower-triangular Cholesky factor L such that A = L * L^T.
 * Assumes A is square, symmetric, and positive definite.
 */
export function choleskyDecompose(matrix: readonly (readonly number[])[]): number[][] {
  const n = matrix.length;
  const lower: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));

  for (let i = 0; i < n; i++) {
    const rowI = matrix[i];
    const lowerI = lower[i];
    if (rowI === undefined || lowerI === undefined || rowI.length !== n) {
      throw new Error("Matrix must be square");
    }

    for (let j = 0; j <= i; j++) {
      const lowerJ = lower[j]!;
      let sum = rowI[j]!;

      for (let k = 0; k < j; k++) {
        sum -= lowerI[k]! * lowerJ[k]!;
      }

      if (i === j) {
        if (sum <= 1e-12) {
          throw new Error(`Matrix is not positive definite at index ${i} (pivot=${sum})`);
        }
        lowerI[j] = Math.sqrt(sum);
      } else {
        lowerI[j] = sum / lowerJ[j]!;
      }
    }
  }

  return lower;
}

/**
 * Solves A * x = b where A is symmetric positive definite, using an existing
 * lower-triangular Cholesky factor L (A = L * L^T).
 */
export function solveWithCholesky(
  lower: readonly (readonly number[])[],
  rhs: readonly number[],
): number[] {
  const n = lower.length;
  if (rhs.length !== n) {
    throw new Error(`Dimension mismatch in solveWithCholesky: ${n} vs ${rhs.length}`);
  }

  // Forward substitution: L * y = b
  const y = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    const row = lower[i]!;
    let sum = rhs[i]!;
    for (let k = 0; k < i; k++) {
      sum -= row[k]! * y[k]!;
    }
    y[i] = sum / row[i]!;
  }

  // Backward substitution: L^T * x = y
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i]!;
    for (let k = i + 1; k < n; k++) {
      sum -= lower[k]![i]! * x[k]!;
    }
    x[i] = sum / lower[i]![i]!;
  }

  return x;
}

/**
 * Solves A * x = b for symmetric positive-definite matrix A.
 */
export function solveSPD(
  matrix: readonly (readonly number[])[],
  rhs: readonly number[],
): number[] {
  const lower = choleskyDecompose(matrix);
  return solveWithCholesky(lower, rhs);
}
