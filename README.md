# Aegis

Adaptive HTTP API gateway in TypeScript/Node.js comparing **Round Robin**, **Least Outstanding Requests**, and **Discounted LinUCB** across heterogeneous and failing backends (`./aegis-gateway`).

## Quickstart

```bash
cd aegis-gateway
npm install
npm run typecheck
npm test
bash experiments/run_experiments.sh
```

Or run with Docker Compose:

```bash
cd aegis-gateway
docker compose up --build
```
