#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

GATEWAY_PORT="${GATEWAY_PORT:-3000}"
PIDS=()

cleanup() {
  for pid in "${PIDS[@]:-}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT

wait_for_health() {
  local url="$1"
  for _ in $(seq 1 40); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
  echo "Timed out waiting for $url" >&2
  return 1
}

echo "Starting 3 local backends (4001, 4002, 4003) and Aegis gateway (${GATEWAY_PORT})..."
PORT=4001 DELAY_MS=5000 npx tsx src/backends/server.ts >/tmp/aegis_b1.log 2>&1 &
PIDS+=($!)
PORT=4002 DELAY_MS=200 npx tsx src/backends/server.ts >/tmp/aegis_b2.log 2>&1 &
PIDS+=($!)
PORT=4003 DELAY_MS=2000 npx tsx src/backends/server.ts >/tmp/aegis_b3.log 2>&1 &
PIDS+=($!)

wait_for_health "http://localhost:4001/health"
wait_for_health "http://localhost:4002/health"
wait_for_health "http://localhost:4003/health"

PORT="$GATEWAY_PORT" BACKENDS="http://localhost:4001,http://localhost:4002,http://localhost:4003" \
  npx tsx src/gateway/server.ts >/tmp/aegis_gw.log 2>&1 &
PIDS+=($!)

wait_for_health "http://localhost:${GATEWAY_PORT}/health"

if [ "$#" -gt 0 ]; then
  SCENARIOS=("$@")
else
  SCENARIOS=(
    homogeneous
    heterogeneous
    sudden-shift
    workload-affinity
    concurrent-saturation
    latency-spikes
    failure-recovery
    noisy-latency
    exploration-overhead
    adaptation-speed
  )
fi

mkdir -p results
SUMMARY_FILE="results/summary_all.csv"
echo "scenario,policy,total_requests,successful_requests,failed_requests,error_rate,duration_ms,throughput_rps,mean_ms,p50_ms,p95_ms,p99_ms,max_ms,routing_mean_us,routing_p95_us,learning_mean_us,learning_p95_us" > "$SUMMARY_FILE"

for scenario in "${SCENARIOS[@]}"; do
  npx tsx src/benchmark/runner.ts \
    --gateway "http://localhost:${GATEWAY_PORT}" \
    --scenario "$scenario" \
    --policy all \
    --seed 42 \
    --out results

  tail -n +2 "results/${scenario}.csv" | sed "s/^/${scenario},/" >> "$SUMMARY_FILE"
done

echo ""
echo "Consolidated summary written to $SUMMARY_FILE"
