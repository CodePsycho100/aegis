import express from "express";

const app = express();

const PORT = Number(process.env.PORT ?? 4001);
const DELAY_MS = Number(process.env.DELAY_MS ?? 100);

app.get("/health", (_req, res) => {
  res.status(200).json({
    status: "healthy",
    port: PORT,
  });
});

app.get("/work", (_req, res) => {
  setTimeout(() => {
    res.status(200).json({
      message: "Work completed",
      port: PORT,
      delayMs: DELAY_MS,
    });
  }, DELAY_MS);
});

app.listen(PORT, () => {
  console.log(`Backend listening on port ${PORT}, delay=${DELAY_MS}ms`);
});