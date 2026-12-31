import { isUsablePublicIP } from "../common/valid-ip.js";
import { BULK_LOOKUP_MAX_IPS } from "../common/bulk-lookup-limits.js";

const MAX_IP_LENGTH = 45;
const MAX_LANG_LENGTH = 35;
const UPSTREAM_TIMEOUT_MS = 10000;
const MAX_CONCURRENT_UPSTREAMS = 5;

const orNull = (value) =>
  value === undefined || value === null || value === "" || value === "-" || value === "N/A"
    ? null
    : value;

const asnOf = (value) => {
  const text = typeof value === "number" ? String(value) : String(value ?? "").trim();
  const digits = /^(?:AS)?(\d+)$/i.exec(text)?.[1];
  return digits ? "AS" + digits : null;
};

const compactResult = (ip, data) => ({
  ip,
  country: orNull(data.country_code)?.toUpperCase() ?? null,
  city: orNull(data.city_name),
  region: orNull(data.region_name),
  latitude: typeof data.latitude === "number" && Number.isFinite(data.latitude) ? data.latitude : null,
  longitude: typeof data.longitude === "number" && Number.isFinite(data.longitude) ? data.longitude : null,
  asn: asnOf(data.asn),
  org: orNull(data.as)
});

const isCleanIP = (ip) =>
  typeof ip === "string" &&
  ip.length <= MAX_IP_LENGTH &&
  isUsablePublicIP(ip);

const getApiKeys = () =>
  String(process.env.IP2LOCATION_API_KEY || "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);

async function lookupOne(ip, key) {
  const url = new URL("https://api.ip2location.io/");
  url.searchParams.set("ip", ip);
  url.searchParams.set("format", "json");

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + key,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch (cause) {
    const error = new Error("IP2Location.io request failed");
    error.statusCode = 503;
    error.cause = cause;
    throw error;
  }

  if (!response.ok) {
    const message = await response.text().catch(() => "");
    const quotaExceeded =
      response.status === 429 ||
      (response.status === 403 && /(quota|monthly|limit|exceed)/i.test(message));

    const noCredits = response.status === 402;
    const error = new Error(
      quotaExceeded || noCredits
        ? "IP2Location.io monthly query quota or credits have been exhausted."
        : "IP2Location.io returned HTTP " + response.status
    );
    error.statusCode = quotaExceeded || noCredits ? 429 : response.status >= 500 ? 503 : 502;
    throw error;
  }

  let data;
  try {
    data = await response.json();
  } catch {
    const error = new Error("IP2Location.io returned invalid JSON.");
    error.statusCode = 502;
    throw error;
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    const error = new Error("IP2Location.io returned an unexpected response.");
    error.statusCode = 502;
    throw error;
  }

  return compactResult(ip, data);
}

export default async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const { ips, lang } = req.body ?? {};

  if (!Array.isArray(ips) || ips.length === 0 || ips.length > BULK_LOOKUP_MAX_IPS) {
    return res.status(400).json({
      error: `ips must be an array of 1-${BULK_LOOKUP_MAX_IPS} IPs`
    });
  }

  if (!ips.every(isCleanIP)) {
    return res.status(400).json({ error: "ips must all be public IPs" });
  }

  if (new Set(ips).size !== ips.length) {
    return res.status(400).json({ error: "ips must not repeat" });
  }

  if (lang !== undefined && (typeof lang !== "string" || lang.length > MAX_LANG_LENGTH)) {
    return res.status(400).json({ error: "Invalid lang" });
  }

  const keys = getApiKeys();
  if (!keys.length) {
    return res.status(503).json({
      error: "IP2LOCATION_API_KEY_MISSING",
      message: "Configure IP2LOCATION_API_KEY as a Worker secret to use Bulk IP Lookup."
    });
  }

  try {
    const results = new Array(ips.length);
    let cursor = 0;

    // Stay below the six simultaneous outgoing connections and 50 subrequest
    // ceiling on the Cloudflare Workers Free plan. The frontend splits larger
    // runs into requests of 40 IPs each.
    const worker = async () => {
      while (true) {
        const index = cursor++;
        if (index >= ips.length) return;
        results[index] = await lookupOne(ips[index], keys[index % keys.length]);
      }
    };

    await Promise.all(
      Array.from(
        { length: Math.min(MAX_CONCURRENT_UPSTREAMS, ips.length) },
        () => worker()
      )
    );

    return res.json({
      source: { id: "ip2locationio", build: null },
      results
    });
  } catch (error) {
    console.error("IP2Location.io bulk lookup failed:", error);
    return res.status(error.statusCode || 502).json({
      error: error.statusCode === 429 ? "IP2LOCATION_QUOTA_EXCEEDED" : "IP2LOCATION_UPSTREAM_FAILED",
      message: error.message
    });
  }
};
