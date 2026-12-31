import { fetchUpstream } from "../common/fetch-with-timeout.js";

const RIPESTAT_BASE = "https://stat.ripe.net/data/";
const MAX_ORIGIN_ASNS = 5;
const VALID_RPKI_STATES = new Set(["valid", "invalid_asn", "invalid_length", "unknown"]);

export const normalizeASN = (value) => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(?:AS)?(\d+)$/i.exec(String(value).trim());
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number > 0 && number <= 4294967295
    ? String(number)
    : null;
};

export const normalizeOriginASNs = (values) => {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(normalizeASN).filter(Boolean))];
};

export const normalizeRPKIState = (value) =>
  VALID_RPKI_STATES.has(value) ? value : "unavailable";

const sourceApp = () => {
  const configured = String(process.env.RIPESTAT_SOURCE_APP || "MyIP")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 64);
  return configured || "MyIP";
};

const fetchRipeStat = async (endpoint, params) => {
  const url = new URL(endpoint + "/data.json", RIPESTAT_BASE);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }
  url.searchParams.set("sourceapp", sourceApp());

  const response = await fetchUpstream(url, {
    headers: { Accept: "application/json" },
    timeoutMs: 10000
  });

  if (!response.ok) {
    throw new Error("RIPEstat " + endpoint + " returned HTTP " + response.status);
  }

  const payload = await response.json();
  if (!payload || payload.status !== "ok" || !payload.data || typeof payload.data !== "object") {
    const detail = Array.isArray(payload?.messages)
      ? payload.messages.map((message) => typeof message === "string" ? message : message?.text).filter(Boolean)[0]
      : null;
    throw new Error(detail || "RIPEstat " + endpoint + " returned an unsuccessful response");
  }
  return payload;
};

const compactRoas = (values) => (Array.isArray(values) ? values : [])
  .slice(0, 20)
  .map((roa) => ({
    origin: normalizeASN(roa?.origin),
    prefix: typeof roa?.prefix === "string" ? roa.prefix : null,
    validity: typeof roa?.validity === "string" ? roa.validity : null,
    maxLength: Number.isInteger(roa?.max_length) ? roa.max_length : null
  }))
  .filter((roa) => roa.origin || roa.prefix);

const validateOrigin = async (prefix, asn) => {
  try {
    const payload = await fetchRipeStat("rpki-validation", { resource: asn, prefix });
    const data = payload.data;
    return {
      asn,
      status: normalizeRPKIState(data.status),
      description: typeof data.description === "string" ? data.description : null,
      roas: compactRoas(data.validating_roas),
      checkedAt: typeof payload.time === "string" ? payload.time : null
    };
  } catch (error) {
    console.warn("RIPEstat RPKI validation failed for AS" + asn + ":", error);
    return {
      asn,
      status: "unavailable",
      description: "The RPKI validator could not be reached for this origin.",
      roas: [],
      checkedAt: null
    };
  }
};

export default async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const ip = req.query.ip;
  if (typeof ip !== "string" || !ip) {
    return res.status(400).json({ error: "No IP address provided" });
  }

  try {
    const networkPayload = await fetchRipeStat("network-info", { resource: ip });
    const network = networkPayload.data;
    const prefix = typeof network.prefix === "string" ? network.prefix : null;
    const allOrigins = normalizeOriginASNs(network.asns);

    if (!prefix || allOrigins.length === 0) {
      return res.json({
        ip,
        status: "not_routed",
        prefix,
        origins: [],
        source: { name: "RIPEstat", url: "https://stat.ripe.net/" },
        checkedAt: typeof networkPayload.time === "string" ? networkPayload.time : null
      });
    }

    const selectedOrigins = allOrigins.slice(0, MAX_ORIGIN_ASNS);
    const origins = await Promise.all(selectedOrigins.map((asn) => validateOrigin(prefix, asn)));

    return res.json({
      ip,
      status: "routed",
      prefix,
      origins,
      originCount: allOrigins.length,
      truncated: allOrigins.length > selectedOrigins.length,
      source: { name: "RIPEstat", url: "https://stat.ripe.net/" },
      checkedAt: typeof networkPayload.time === "string" ? networkPayload.time : null
    });
  } catch (error) {
    console.error("RIPEstat RPKI check failed:", error);
    return res.status(502).json({
      error: "RIPESTAT_UNAVAILABLE",
      message: "RIPEstat is temporarily unavailable. Please try again later."
    });
  }
};
