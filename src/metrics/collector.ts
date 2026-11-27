import { summarizeValues, type SummaryStats } from "./stats.js";

export interface PolicyMetricsSnapshot {
  requests: number;
  errors: number;
  routingOverheadUs: SummaryStats;
  learningOverheadUs: SummaryStats;
  backendCounts: Record<string, number>;
}

export class MetricsCollector {
  private routingTimesUs = new Map<string, number[]>();
  private learningTimesUs = new Map<string, number[]>();
  private requestCounts = new Map<string, number>();
  private errorCounts = new Map<string, number>();
  private backendSelections = new Map<string, Map<string, number>>();

  recordSelection(policy: string, backend: string, routingTimeUs: number): void {
    this.requestCounts.set(policy, (this.requestCounts.get(policy) ?? 0) + 1);

    const routingArr = this.routingTimesUs.get(policy) ?? [];
    routingArr.push(routingTimeUs);
    this.routingTimesUs.set(policy, routingArr);

    let perBackend = this.backendSelections.get(policy);
    if (perBackend === undefined) {
      perBackend = new Map<string, number>();
      this.backendSelections.set(policy, perBackend);
    }
    perBackend.set(backend, (perBackend.get(backend) ?? 0) + 1);
  }

  recordCompletion(policy: string, success: boolean, learningTimeUs?: number): void {
    if (!success) {
      this.errorCounts.set(policy, (this.errorCounts.get(policy) ?? 0) + 1);
    }
    if (learningTimeUs !== undefined) {
      const learnArr = this.learningTimesUs.get(policy) ?? [];
      learnArr.push(learningTimeUs);
      this.learningTimesUs.set(policy, learnArr);
    }
  }

  getSnapshot(): Record<string, PolicyMetricsSnapshot> {
    const policies = new Set<string>([
      ...this.requestCounts.keys(),
      ...this.routingTimesUs.keys(),
    ]);

    const result: Record<string, PolicyMetricsSnapshot> = {};
    for (const policy of policies) {
      const backendMap = this.backendSelections.get(policy) ?? new Map<string, number>();
      const backendCounts: Record<string, number> = {};
      for (const [k, v] of backendMap.entries()) {
        backendCounts[k] = v;
      }
      result[policy] = {
        requests: this.requestCounts.get(policy) ?? 0,
        errors: this.errorCounts.get(policy) ?? 0,
        routingOverheadUs: summarizeValues(this.routingTimesUs.get(policy) ?? []),
        learningOverheadUs: summarizeValues(this.learningTimesUs.get(policy) ?? []),
        backendCounts,
      };
    }
    return result;
  }

  reset(): void {
    this.routingTimesUs.clear();
    this.learningTimesUs.clear();
    this.requestCounts.clear();
    this.errorCounts.clear();
    this.backendSelections.clear();
  }
}
