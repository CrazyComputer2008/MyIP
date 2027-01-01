import express from "express";
import { handleAsNodeRequest } from "cloudflare:node";
import { env } from "cloudflare:workers";

import { isValidDomain, isValidIP, isUsablePublicIP } from "../common/valid-ip.js";
import { isValidBgpPrefix } from "../common/bgp-prefix.js";
import { parseAsnInput } from "../common/asn-input.js";
import { parseApiKeys } from "../common/api-keys.js";
import { setUpstreamUserAgent } from "../common/fetch-with-timeout.js";
import bulkLookupHandler from "./bulk-lookup.js";
import { lookupMaxMindR2, getMaxMindStorageStatus } from "./maxmind-r2.js";
import whoisHandler from "./whois.js";
import dnsResolverHandler from "./dns-resolver.js";
import { handleMacChecker, getOuiStorageStatus } from "./mac-checker.js";
import { SERVICE_STATUS_BATCH_COUNT, getServiceStatusOverview, refreshServiceStatusBatch, refreshServiceStatusProviderDetail } from "./service-status-r2.js";
import { STATUS_PROVIDER_IDS } from "../server/service-status-providers.js";

import ipLocateHandler from "../api/iplocate.js";
import ipInfoHandler from "../api/ipinfo.js";
import ipApiComHandler from "../api/ipapi-com.js";
import bigDataCloudHandler from "../api/bigdatacloud.js";
import ipApiIsHandler from "../api/ipapi-is.js";
import ip2LocationHandler from "./ip2location-io.js";
import githubStarsHandler from "../api/github-stars.js";
import globalpingProbesHandler from "../api/globalping-probes.js";
import ooniBlockingHandler from "../api/ooni-blocking.js";
import ipCheckingHandler from "../api/ipcheck-ing.js";
import ipBlocklistHandler from "../api/ip-blocklist.js";
import googleMapHandler from "./google-map.js";
import cfRadarHandler from "./cf-radar.js";
import asnProfileHandler from "./asn-profile.js";
import asnHistoryHandler from "./asn-history.js";
import asnConnectivityHandler from "./asn-connectivity.js";
import { createReport, getReport, isReportSharingConfigured } from "./share-report.js";

const app = express();
const DAY = 24 * 60 * 60;

// Cloudflare Dashboard bindings are available through the native Workers
// env object. Copy the known text/secret bindings into process.env before
// dispatching requests so shared Node-compatible API handlers can read them
// consistently, including on Dashboard Git-based deployments.
const WORKER_ENV_NAMES = [
  "VITE_SITE_URL",
  "ALLOWED_DOMAINS",
  "RIPESTAT_SOURCE_APP",
  "IPLOCATE_IO_API_KEY",
  "IPINFO_API_KEY",
  "IPINFO_API_TOKEN",
  "BIGDATACLOUD_API_KEY",
  "IPAPIIS_API_KEY",
  "IP2LOCATION_API_KEY",
  "GOOGLE_MAP_API_KEY",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_API",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_KV_NAMESPACE_ID",
  "IPCHECKING_API_KEY",
  "IPCHECKING_API_ENDPOINT"
];

const populateWorkerEnvironment = (_req, _res, next) => {
  for (const name of WORKER_ENV_NAMES) {
    const value = env[name];
    if (value !== undefined && value !== null) {
      process.env[name] = String(value);
    }
  }

  const siteUrl = (process.env.VITE_SITE_URL || "https://ip.qfj-homelab.net").replace(/\/+$/, "");
  setUpstreamUserAgent("MyIP/8.4.0/" + siteUrl);
  next();
};

app.disable("x-powered-by");
app.use(express.json({ limit: "500kb" }));
app.use(populateWorkerEnvironment);

const allowedRefererHosts = () => new Set(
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
  if (refererHost !== requestHost && !allowedRefererHosts().has(refererHost)) {
    return res.status(403).json({ error: "Access denied" });
  }

  next();
};

const publicCache = (seconds) => (_req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode < 400) {
      res.setHeader("Cache-Control", "public, max-age=" + seconds);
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

  Object.defineProperty(req, "query", {
    value: { ...req.query, domain },
    configurable: true,
    writable: true,
    enumerable: true
  });

  next();
};

app.use("/api", noStore);

app.get("/api/_worker/health", async (_req, res) => {
  const [datasets, oui] = await Promise.all([
    getMaxMindStorageStatus().catch((error) => ({
      configured: false,
      ready: false,
      reason: error.message
    })),
    getOuiStorageStatus(env.MYIP_DATASETS).catch(() => ({
      configured: Boolean(env.MYIP_DATASETS),
      ready: false,
      files: 0
    }))
  ]);

  res.json({
    ok: true,
    service: "myip",
    runtime: "cloudflare-workers",
    version: "8.4.0",
    datasets: { maxmind: datasets, oui },
    bulkLookup: {
      provider: "maxmind",
      configured: Boolean(datasets.ready),
      maxIpsPerRequest: 40
    },
    migratedApis: [
      "configs",
      "iplocate",
      "ipapicom",
      "bigdatacloud",
      "ipapiis",
      "ip2locationio",
      "ipinfo",
      "macchecker",
      "maxmind",
      "bulk-lookup",
      "whois",
      "dnsresolver",
      "ipchecking",
      "ipblocklist",
      "github-stars",
      "globalping-probes",
      "ooni-blocking",
      "google-map",
      "cfradar",
      "asn-profile",
      "asn-history",
      "asn-connectivity",
      "report",
      "service-status"
    ]
  });
});

app.use("/api", sameSiteReferer);

app.get("/api/configs", publicCache(60 * 60), async (_req, res) => {
  const maxmindStatus = await getMaxMindStorageStatus().catch(() => ({ ready: false }));

  res.json({
    map: parseApiKeys(process.env.GOOGLE_MAP_API_KEY).length > 0,
    maxmind: Boolean(maxmindStatus.ready),
    iplocate: parseApiKeys(process.env.IPLOCATE_IO_API_KEY).length > 0,
    ipinfo: parseApiKeys(process.env.IPINFO_API_KEY, process.env.IPINFO_API_TOKEN).length > 0,
    bigdatacloud: parseApiKeys(process.env.BIGDATACLOUD_API_KEY).length > 0,
    ipapiis: parseApiKeys(process.env.IPAPIIS_API_KEY).length > 0,
    ip2locationio: parseApiKeys(process.env.IP2LOCATION_API_KEY).length > 0,
    ipChecking: Boolean(process.env.IPCHECKING_API_KEY && process.env.IPCHECKING_API_ENDPOINT),
    cloudFlare: parseApiKeys(process.env.CLOUDFLARE_API_KEY || process.env.CLOUDFLARE_API).length > 0,
    reportSharing: isReportSharingConfigured(),
    userStorage: false,
    bulkLookupSource: "maxmind"
  });
});


app.post("/api/service-status/refresh", async (req, res) => {
  const rawBatch = req.query.batch;
  const batchIndex = typeof rawBatch === "string" ? Number(rawBatch) : NaN;
  const runId = req.query.runId;
  if (!Number.isInteger(batchIndex) || batchIndex < 0 || batchIndex >= SERVICE_STATUS_BATCH_COUNT) {
    return res.status(400).json({ error: "Invalid Service Status batch" });
  }
  if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(runId)) {
    return res.status(400).json({ error: "Invalid Service Status refresh run ID" });
  }

  try {
    res.json(await refreshServiceStatusBatch(env.MYIP_DATASETS, {
      siteUrl: process.env.VITE_SITE_URL || "https://ip.qfj-homelab.net",
      batchIndex,
      runId
    }));
  } catch (error) {
    console.error("MyIP Service Status live refresh error:", error);
    res.status(503).json({ error: "SERVICE_STATUS_UNAVAILABLE" });
  }
});

app.get("/api/service-status", async (_req, res) => {
  try {
    res.json(await getServiceStatusOverview(env.MYIP_DATASETS));
  } catch (error) {
    console.error("MyIP Service Status overview error:", error);
    res.status(503).json({ error: "SERVICE_STATUS_UNAVAILABLE" });
  }
});

app.get("/api/service-status/detail", async (req, res) => {
  const id = req.query.id;
  if (typeof id !== "string" || !STATUS_PROVIDER_IDS.has(id)) {
    return res.status(400).json({ error: "Invalid service provider" });
  }

  try {
    const provider = await refreshServiceStatusProviderDetail(env.MYIP_DATASETS, id, {
      siteUrl: process.env.VITE_SITE_URL || "https://ip.qfj-homelab.net"
    });
    res.json({
      id,
      components: provider?.components ?? [],
      incidents: provider?.incidents ?? []
    });
  } catch (error) {
    console.error("MyIP Service Status live detail error:", error);
    res.status(503).json({ error: "SERVICE_STATUS_UNAVAILABLE" });
  }
});

app.get("/api/iplocate", requirePublicIP, publicCache(DAY), ipLocateHandler);
app.get("/api/ipinfo", requirePublicIP, publicCache(DAY), ipInfoHandler);
app.get("/api/ipapicom", requirePublicIP, publicCache(DAY), ipApiComHandler);
app.get("/api/bigdatacloud", requirePublicIP, publicCache(DAY), bigDataCloudHandler);
app.get("/api/ipapiis", requirePublicIP, publicCache(DAY), ipApiIsHandler);
app.get("/api/ip2locationio", requirePublicIP, publicCache(DAY), ip2LocationHandler);

app.get("/api/maxmind", requirePublicIP, publicCache(DAY), async (req, res) => {
  try {
    res.json(await lookupMaxMindR2(req.query.ip, req.query.lang));
  } catch (error) {
    console.error("MyIP MaxMind Worker API error:", error);
    res.status(error.statusCode || 503).json({
      error: error.code || "MAXMIND_UNAVAILABLE",
      message: error.message
    });
  }
});
app.get("/api/ipchecking", requirePublicIP, ipCheckingHandler);
app.get("/api/ipblocklist", requirePublicIP, ipBlocklistHandler);

app.post("/api/bulk-lookup", bulkLookupHandler);

const requireValidASN = (req, res, next) => {
  const parsed = parseAsnInput(req.query.asn);
  if (parsed === null) return res.status(400).json({ error: "Invalid ASN" });
  Object.defineProperty(req, "query", { value: { ...req.query, asn: String(parsed) }, configurable: true, writable: true, enumerable: true });
  next();
};

const requireValidPrefix = (req, res, next) => {
  const prefix = req.query.prefix;
  if (typeof prefix !== "string" || !isValidBgpPrefix(prefix)) return res.status(400).json({ error: "Invalid prefix" });
  next();
};

app.get("/api/cfradar", cfRadarHandler);
app.get("/api/asn-profile", requireValidASN, asnProfileHandler);
app.get("/api/asn-history", requireValidPrefix, asnHistoryHandler);
app.get("/api/asn-connectivity", requireValidASN, asnConnectivityHandler);
app.get("/api/map", googleMapHandler);
app.post("/api/report", createReport);
app.get("/api/report/:id", getReport);
app.get("/api/whois", publicCache(DAY), whoisHandler);
app.get("/api/dnsresolver", dnsResolverHandler);
app.get("/api/macchecker", publicCache(30 * DAY), (req, res) =>
  handleMacChecker(req, res, { bucket: env.MYIP_DATASETS })
);

app.get("/api/github-stars", publicCache(DAY), githubStarsHandler);
app.get("/api/globalping-probes", publicCache(7 * DAY), globalpingProbesHandler);
app.get("/api/ooni-blocking", requireDomain, publicCache(DAY), ooniBlockingHandler);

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

export default {
  fetch(request) {
    return handleAsNodeRequest(8787, request);
  }
};
