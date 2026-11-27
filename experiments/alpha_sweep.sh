#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

GATEWAY_PORT="${GATEWAY_PORT:-3010}"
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

PORT=4101 DELAY_MS=100 npx tsx src/backends/server.ts >/tmp/aegis_ab1.log 2>&1 &
PIDS+=($!)
PORT=4102 DELAY_MS=100 npx tsx src/backends/server.ts >/tmp/aegis_ab2.log 2>&1 &
PIDS+=($!)
PORT=4103 DELAY_MS=100 npx tsx src/backends/server.ts >/tmp/aegis_ab3.log 2>&1 &
PIDS+=($!)

wait_for_health "http://localhost:4101/health"
wait_for_health "http://localhost:4102/health"
wait_for_health "http://localhost:4103/health"

PORT="$GATEWAY_PORT" BACKENDS="http://localhost:4101,http://localhost:4102,http://localhost:4103" \
  npx tsx src/gateway/server.ts >/tmp/aegis_agw.log 2>&1 &
PIDS+=($!)
wait_for_health "http://localhost:${GATEWAY_PORT}/health"

mkdir -p results
ALPHAS=(0.0 0.1 0.3 0.5 1.0 2.0)

for alpha in "${ALPHAS[@]}"; do
  echo ""
  echo "--- Running exploration-overhead with alpha=${alpha} ---"
  npx tsx src/benchmark/runner.ts \
    --gateway "http://localhost:${GATEWAY_PORT}" \
    --scenario exploration-overhead \
    --policy linucb \
    --alpha "$alpha" \
    --seed 42 \
    --tag "alpha_${alpha}" \
    --out results
done
