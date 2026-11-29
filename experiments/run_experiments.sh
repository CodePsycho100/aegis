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

echo "Starting 3 backends (4001, 4002, 4003) and gateway (${GATEWAY_PORT})..."
PORT=4001 DELAY_MS=250 npx tsx src/backends/server.ts >/tmp/aegis_b1.log 2>&1 &
PIDS+=($!)
PORT=4002 DELAY_MS=20 npx tsx src/backends/server.ts >/tmp/aegis_b2.log 2>&1 &
PIDS+=($!)
PORT=4003 DELAY_MS=100 npx tsx src/backends/server.ts >/tmp/aegis_b3.log 2>&1 &
PIDS+=($!)

wait_for_health "http://localhost:4001/health"
wait_for_health "http://localhost:4002/health"
wait_for_health "http://localhost:4003/health"

PORT="$GATEWAY_PORT" BACKENDS="http://localhost:4001,http://localhost:4002,http://localhost:4003" \
  npx tsx src/gateway/server.ts >/tmp/aegis_gw.log 2>&1 &
PIDS+=($!)

wait_for_health "http://localhost:${GATEWAY_PORT}/health"

GATEWAY_URL="http://localhost:${GATEWAY_PORT}" npx tsx src/benchmark/run.ts "${1:-all}"
