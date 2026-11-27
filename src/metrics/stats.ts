export interface SummaryStats {
  count: number;
  mean: number;
  stdDev: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface RequestMetricRecord {
  index: number;
  policy: string;
  workloadType: string;
  complexity: number;
  backend: string;
  statusCode: number;
  latencyMs: number;
  gatewayRoutingUs: number;
  success: boolean;
}

export interface BenchmarkSummary {
  policy: string;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  errorRate: number;
  durationMs: number;
  throughputRps: number;
  latencyMs: SummaryStats;
  routingOverheadUs: SummaryStats;
  learningOverheadUs: SummaryStats | undefined;
  backendDistribution: Record<string, { count: number; share: number }>;
}

/**
 * Computes a percentile using linear interpolation (nearest-rank / R-7 style).
 */
export function percentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  if (p <= 0) {
    return sortedValues[0]!;
  }
  if (p >= 100) {
    return sortedValues[sortedValues.length - 1]!;
  }

  const rank = (p / 100) * (sortedValues.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;

  return sortedValues[low]! * (1 - weight) + sortedValues[high]! * weight;
}

export function summarizeValues(values: readonly number[]): SummaryStats {
  if (values.length === 0) {
    return {
      count: 0,
      mean: 0,
      stdDev: 0,
      min: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      max: 0,
    };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const count = sorted.length;
  let sum = 0;
  for (const v of sorted) {
    sum += v;
  }
  const mean = sum / count;

  let sqDiffSum = 0;
  for (const v of sorted) {
    const diff = v - mean;
    sqDiffSum += diff * diff;
  }
  const stdDev = Math.sqrt(sqDiffSum / count);

  return {
    count,
    mean,
    stdDev,
    min: sorted[0]!,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[count - 1]!,
  };
}

export function summarizeBenchmark(
  policy: string,
  records: readonly RequestMetricRecord[],
  durationMs: number,
  learningOverheadsUs?: readonly number[],
): BenchmarkSummary {
  const totalRequests = records.length;
  const successful = records.filter((r) => r.success);
  const failedRequests = totalRequests - successful.length;
  const errorRate = totalRequests === 0 ? 0 : failedRequests / totalRequests;
  const throughputRps = durationMs > 0 ? (totalRequests / durationMs) * 1000 : 0;

  const latencies = records.map((r) => r.latencyMs);
  const routingOverheads = records.map((r) => r.gatewayRoutingUs);

  const counts = new Map<string, number>();
  for (const rec of records) {
    counts.set(rec.backend, (counts.get(rec.backend) ?? 0) + 1);
  }

  const backendDistribution: Record<string, { count: number; share: number }> = {};
  for (const [backend, count] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    backendDistribution[backend] = {
      count,
      share: totalRequests === 0 ? 0 : count / totalRequests,
    };
  }

  return {
    policy,
    totalRequests,
    successfulRequests: successful.length,
    failedRequests,
    errorRate,
    durationMs,
    throughputRps,
    latencyMs: summarizeValues(latencies),
    routingOverheadUs: summarizeValues(routingOverheads),
    learningOverheadUs:
      learningOverheadsUs !== undefined && learningOverheadsUs.length > 0
        ? summarizeValues(learningOverheadsUs)
        : undefined,
    backendDistribution,
  };
}

export function summariesToCsv(summaries: readonly BenchmarkSummary[]): string {
  const header = [
    "policy",
    "total_requests",
    "successful_requests",
    "failed_requests",
    "error_rate",
    "duration_ms",
    "throughput_rps",
    "mean_ms",
    "p50_ms",
    "p95_ms",
    "p99_ms",
    "max_ms",
    "routing_mean_us",
    "routing_p95_us",
    "learning_mean_us",
    "learning_p95_us",
  ].join(",");

  const rows = summaries.map((s) =>
    [
      s.policy,
      s.totalRequests,
      s.successfulRequests,
      s.failedRequests,
      s.errorRate.toFixed(4),
      s.durationMs.toFixed(2),
      s.throughputRps.toFixed(2),
      s.latencyMs.mean.toFixed(2),
      s.latencyMs.p50.toFixed(2),
      s.latencyMs.p95.toFixed(2),
      s.latencyMs.p99.toFixed(2),
      s.latencyMs.max.toFixed(2),
      s.routingOverheadUs.mean.toFixed(2),
      s.routingOverheadUs.p95.toFixed(2),
      s.learningOverheadUs ? s.learningOverheadUs.mean.toFixed(2) : "",
      s.learningOverheadUs ? s.learningOverheadUs.p95.toFixed(2) : "",
    ].join(","),
  );

  return [header, ...rows].join("\n") + "\n";
}
