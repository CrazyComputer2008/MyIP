import express from "express";
import { httpServerHandler } from "cloudflare:node";

const app = express();

app.disable("x-powered-by");

app.use(express.json({
  limit: "500kb"
}));

// Worker runtime health check
app.get("/api/_worker/health", (_req, res) => {
  res.set("Cache-Control", "no-store");

  res.json({
    ok: true,
    service: "myip",
    runtime: "cloudflare-workers",
    phase: "backend-bootstrap"
  });
});

// Explicitly identify APIs that have not been migrated yet.
app.use("/api", (req, res) => {
  res.set("Cache-Control", "no-store");

  res.status(501).json({
    error: "API_NOT_MIGRATED",
    message: "This API endpoint has not been migrated yet.",
    path: req.originalUrl
  });
});

app.listen(8787);

export default httpServerHandler({
  port: 8787
});
