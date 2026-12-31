import express from "express";
import { httpServerHandler } from "cloudflare:node";

import { isValidDomain, isValidIP, isUsablePublicIP } from "../common/valid-ip.js";
import { setUpstreamUserAgent } from "../common/fetch-with-timeout.js";

import ipLocateHandler from "../api/iplocate.js";
import ipApiComHandler from "../api/ipapi-com.js";
import bigDataCloudHandler from "../api/bigdatacloud.js";
import ipApiIsHandler from "../api/ipapi-is.js";
import ip2LocationHandler from "../api/ip2location-io.js";
import githubStarsHandler from "../api/github-stars.js";
import globalpingProbesHandler from "../api/globalping-probes.js";
import ooniBlockingHandler from "../api/ooni-blocking.js";

const app = express();
const DAY = 24 * 60 * 60;

app.disable("x-powered-by");
app.use(express.json({ limit: "500kb" }));

// Use JSON logging in Workers. Pino's pretty transport is intended for
// long-running Node.js processes and is not used in this runtime.
setUpstreamUserAgent(
  \`MyIP/8.4.0/\${(process.env.VITE_SITE_URL || "https://ip.qfj-homelab.net").replace(/\\/+$/, "")}\`
);

const allowedRefererHosts = new Set(
  (process.env.ALLOWED_DOMAINS || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
);

const noStore = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

const sameSiteReferer = (req, res, next) => {
  const referer = req.get("referer");
  if (!referer) {
    return res.status(403).json({ error: "What are you doing?" });
  }

  let refererHost;
  try {
    refererHost = new URL(referer).hostname.toLowerCase();
  } catch {
    return res.status(403).json({ error: "Access denied" });
  }

  const requestHost = String(req.hostname || "").toLowerCase();
  if (refererHost !== requestHost && !allowedRefererHosts.has(refererHost)) {
    return res.status(403).json({ error: "Access denied" });
  }

  next();
};

const publicCache = (seconds) => (req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode < 400) {
      res.setHeader("Cache-Control", \`public, max-age=\${seconds}\`);
    }
    return originalJson(body);
  };
  next();
};

const requirePublicIP = (req, res, next) => {
  const ip = req.query.ip;

  if (typeof ip !== "string" || !ip) {
    return res.status(400).json({ error: "No IP address provided" });
  }
  if (!isValidIP(ip)) {
    return res.status(400).json({ error: "Invalid IP address" });
  }
  if (!isUsablePublicIP(ip)) {
    return res.status(400).json({ error: "Not a public IP address" });
  }

  next();
};

const requireDomain = (req, res, next) => {
  const raw = req.query.domain;
  if (typeof raw !== "string" || !raw) {
    return res.status(400).json({ error: "No domain provided" });
  }

  const domain = raw.toLowerCase();
  if (!isValidDomain(domain)) {
    return res.status(400).json({ error: "Invalid domain" });
  }

  // Express 5 exposes req.query through a getter. Define an own property so
  // downstream handlers receive the normalized hostname consistently.
  Object.defineProperty(req, "query", {
    value: { ...req.query, domain },
    configurable: true,
    writable: true,
    enumerable: true
  });

  next();
};

// Common API headers and referer gate. The health endpoint is intentionally
// available without a Referer so deployments can be checked by monitoring.
app.use("/api", noStore);
app.get("/api/_worker/health", (_req, res) => {
  res.json({
    ok: true,
    service: "myip",
    runtime: "cloudflare-workers",
    version: "8.4.0",
    migratedApis: [
      "configs",
      "iplocate",
      "ipapicom",
      "bigdatacloud",
      "ipapiis",
      "ip2locationio",
      "github-stars",
      "globalping-probes",
      "ooni-blocking"
    ]
  });
});

app.use("/api", sameSiteReferer);

// Feature flags must reflect only the routes available in this Worker build.
// MaxMind and the account/report features remain disabled until their data and
// storage adapters have been migrated.
app.get("/api/configs", publicCache(60 * 60), (_req, res) => {
  res.json({
    map: false,
    iplocate: Boolean(process.env.IPLOCATE_IO_API_KEY),
    bigdatacloud: Boolean(process.env.BIGDATACLOUD_API_KEY),
    ipapiis: Boolean(process.env.IPAPIIS_API_KEY),
    ip2locationio: Boolean(process.env.IP2LOCATION_API_KEY),
    ipChecking: false,
    cloudFlare: false,
    reportSharing: false,
    userStorage: false,
    bulkLookupSource: "maxmind"
  });
});

// IP geolocation providers. The key-free IP-API source works without a
// secret; the other providers are enabled by /api/configs only when keyed.
app.get("/api/iplocate", requirePublicIP, publicCache(DAY), ipLocateHandler);
app.get("/api/ipapicom", requirePublicIP, publicCache(DAY), ipApiComHandler);
app.get("/api/bigdatacloud", requirePublicIP, publicCache(DAY), bigDataCloudHandler);
app.get("/api/ipapiis", requirePublicIP, publicCache(DAY), ipApiIsHandler);
app.get("/api/ip2locationio", requirePublicIP, publicCache(DAY), ip2LocationHandler);

// Public upstream-backed tools.
app.get("/api/github-stars", publicCache(DAY), githubStarsHandler);
app.get("/api/globalping-probes", publicCache(7 * DAY), globalpingProbesHandler);
app.get("/api/ooni-blocking", requireDomain, publicCache(DAY), ooniBlockingHandler);

// Explicitly report local-dataset APIs as unavailable until R2/MMDB support
// is added. Do not silently return fake or incomplete GeoIP data.
app.get("/api/maxmind", (_req, res) => {
  res.status(503).json({
    error: "DATASET_NOT_MIGRATED",
    message: "MaxMind datasets have not yet been connected to R2."
  });
});

// All other backend routes remain visibly unavailable rather than returning
// the SPA index.html or pretending that an unimplemented API succeeded.
app.use("/api", (req, res) => {
  res.status(501).json({
    error: "API_NOT_MIGRATED",
    message: "This MyIP API endpoint has not been migrated to Workers yet.",
    path: req.originalUrl
  });
});

app.use((error, _req, res, _next) => {
  console.error("MyIP Worker API error:", error);
  if (res.headersSent) return;
  res.status(500).json({ error: "Internal server error" });
});

app.listen(8787);

export default httpServerHandler({ port: 8787 });
