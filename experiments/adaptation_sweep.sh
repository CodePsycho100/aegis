#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

GATEWAY_PORT="${GATEWAY_PORT:-3011}"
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

PORT=4201 DELAY_MS=100 npx tsx src/backends/server.ts >/tmp/aegis_db1.log 2>&1 &
PIDS+=($!)
PORT=4202 DELAY_MS=100 npx tsx src/backends/server.ts >/tmp/aegis_db2.log 2>&1 &
PIDS+=($!)
PORT=4203 DELAY_MS=100 npx tsx src/backends/server.ts >/tmp/aegis_db3.log 2>&1 &
PIDS+=($!)

wait_for_health "http://localhost:4201/health"
wait_for_health "http://localhost:4202/health"
wait_for_health "http://localhost:4203/health"

PORT="$GATEWAY_PORT" BACKENDS="http://localhost:4201,http://localhost:4202,http://localhost:4203" \
  npx tsx src/gateway/server.ts >/tmp/aegis_dgw.log 2>&1 &
PIDS+=($!)
wait_for_health "http://localhost:${GATEWAY_PORT}/health"

mkdir -p results

for scenario in sudden-shift failure-recovery adaptation-speed; do
  for gamma in 1.0 0.96; do
    echo ""
    echo "--- Scenario=${scenario}, discountFactor=${gamma} ---"
    npx tsx src/benchmark/runner.ts \
      --gateway "http://localhost:${GATEWAY_PORT}" \
      --scenario "$scenario" \
      --policy linucb \
      --discount "$gamma" \
      --seed 42 \
      --tag "gamma_${gamma}" \
      --out results
  done
done
