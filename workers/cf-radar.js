import { fetchUpstream } from "../common/fetch-with-timeout.js";
import { parseCidr, formatIPv4 } from "../common/ip-math.js";
import { getMaxMindReaders } from "./maxmind-r2.js";

const RADAR_TIMEOUT_MS = 12000;
const OUTAGE_TIMEOUT_MS = 25000;\nconst RADAR_CACHE_HOST = "https://ip.qfj-homelab.net";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_EVENTS = 30;
const HIJACK_MIN_CONFIDENCE = 12;
const HIJACK_MIN_PEERS = 10;
const HIJACK_LIMIT = 5;

const radarKey = () => String(process.env.CLOUDFLARE_API_KEY || process.env.CLOUDFLARE_API || "").trim() || null;

export const hasRadarApiKey = () => Boolean(radarKey());

export async function fetchFromCloudflare(endpoint, { timeoutMs = RADAR_TIMEOUT_MS } = {}) {
  const key = radarKey();
  if (!key) throw new Error("CLOUDFLARE_API_KEY_MISSING");
  const url = new URL("https://api.cloudflare.com/client/v4" + endpoint);
  const response = await fetchUpstream(url, {
    timeoutMs,
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
      Accept: "application/json"
    }
  });
  if (!response.ok) throw new Error("Cloudflare Radar returned HTTP " + response.status);
  const body = await response.json();
  if (body?.success === false) throw new Error("Cloudflare Radar reported an unsuccessful response");
  return body;
}

const asnValue = (raw) => {
  const match = /^(?:AS)?([0-9]{1,10})$/i.exec(String(raw || "").trim());
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 && value <= 4294967295 ? value : null;
};

const parseValue = (value) => {
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number : null;
};

const percent = (value) => {
  const number = parseValue(value);
  return number === null ? undefined : number.toFixed(2) + "%";
};

const rate = (value, decimals = 1, unit = " Mbps") => {
  const number = parseValue(value);
  return number === null ? undefined : number.toFixed(decimals) + unit;
};

const count = (value) => {
  const number = parseValue(value);
  return number === null ? undefined : Math.round(number).toLocaleString("en-US");
};

const shapeAsnSummary = (data) => {
  const summary = {
    asnName: data.asnInfo?.result?.asn?.name,
    asnCountryCode: data.asnInfo?.result?.asn?.country,
    asnOrgName: data.asnInfo?.result?.asn?.orgName,
    estimatedUsers: count(data.asnInfo?.result?.asn?.estimatedUsers?.estimatedUsers),
    IPv4_Pct: percent(data.ipVersion?.result?.summary_0?.IPv4),
    IPv6_Pct: percent(data.ipVersion?.result?.summary_0?.IPv6),
    HTTP_Pct: percent(data.httpProtocol?.result?.summary_0?.http),
    HTTPS_Pct: percent(data.httpProtocol?.result?.summary_0?.https),
    Desktop_Pct: percent(data.deviceType?.result?.summary_0?.desktop),
    Mobile_Pct: percent(data.deviceType?.result?.summary_0?.mobile),
    Bot_Pct: percent(data.botType?.result?.summary_0?.bot),
    Human_Pct: percent(data.botType?.result?.summary_0?.human),
    speedDownload: rate(data.quality?.result?.summary_0?.bandwidthDownload),
    speedUpload: rate(data.quality?.result?.summary_0?.bandwidthUpload),
    latency: rate(data.quality?.result?.summary_0?.latencyIdle, 0, " ms"),
    jitter: rate(data.quality?.result?.summary_0?.jitterIdle, 1, " ms")
  };
  return Object.fromEntries(Object.entries(summary).filter(([, value]) => value !== undefined));
};

export const fetchAsnSummary = async (rawAsn) => {
  const asn = asnValue(rawAsn);
  if (!asn) throw new Error("Invalid ASN");
  const endpoints = {
    asnInfo: "/radar/entities/asns/" + asn,
    ipVersion: "/radar/http/summary/ip_version?asn=" + asn + "&dateRange=7d",
    httpProtocol: "/radar/http/summary/http_protocol?asn=" + asn + "&dateRange=7d",
    deviceType: "/radar/http/summary/device_type?asn=" + asn + "&dateRange=7d",
    botType: "/radar/http/summary/bot_class?asn=" + asn + "&dateRange=7d",
    quality: "/radar/quality/speed/summary?asn=" + asn
  };
  const entries = Object.entries(endpoints);
  const settled = await Promise.allSettled(entries.map(([, path]) => fetchFromCloudflare(path)));
  const data = {};
  const failed = [];
  settled.forEach((result, index) => {
    if (result.status === "fulfilled") data[entries[index][0]] = result.value;
    else if (result.reason?.status !== 404) failed.push(entries[index][0]);
  });
  if (failed.length === entries.length) throw new Error("All Cloudflare Radar ASN segments failed");
  return { summary: shapeAsnSummary(data), failedSegments: failed };
};

export const normalizePrefixOrigins = (result) => {
  if (!Array.isArray(result?.prefix_origins)) throw new Error("Malformed Cloudflare Radar BGP prefix response");
  return result.prefix_origins.map((row) => ({
    prefix: row.prefix,
    rpki: row.rpki_validation || "Unknown",
    peers: row.peer_count ?? 0
  })).filter((row) => typeof row.prefix === "string");
};

const buildCountryShares = async (prefixRows) => {
  const blocks = (prefixRows || [])
    .map((row) => parseCidr(row.prefix))
    .filter((block) => block?.family === 4)
    .map((block) => ({ start: block.network, size: 2n ** BigInt(32 - block.prefix) }))
    .sort((a, b) => a.start === b.start ? Number(b.size - a.size) : (a.start < b.start ? -1 : 1));

  if (!blocks.length) return { shares: [], complete: true };

  let readers;
  try {
    readers = await getMaxMindReaders();
  } catch {
    return { shares: [], complete: false };
  }

  const weightByCountry = new Map();
  let total = 0;
  let coveredUntil = -1n;
  let budget = 2000;

  for (const block of blocks) {
    if (block.start <= coveredUntil) continue;
    coveredUntil = block.start + block.size - 1n;

    const stop = Number(block.start + block.size);
    let cursor = Number(block.start);
    while (cursor < stop) {
      if (budget-- <= 0) return { shares: [], complete: false };
      let result;
      try {
        result = readers.city.getWithPrefixLength(formatIPv4(BigInt(cursor)));
      } catch {
        return { shares: [], complete: false };
      }
      if (!Array.isArray(result) || !Number.isInteger(result[1]) || result[1] < 0 || result[1] > 32) {
        return { shares: [], complete: false };
      }
      const [record, prefixLength] = result;
      const networkSize = 2 ** (32 - prefixLength);
      const next = (Math.floor(cursor / networkSize) + 1) * networkSize;
      const weight = Math.min(next, stop) - cursor;
      const country = record?.country?.iso_code || null;
      if (country) {
        weightByCountry.set(country, (weightByCountry.get(country) || 0) + weight);
        total += weight;
      }
      cursor = next;
    }
  }

  if (!total) return { shares: [], complete: true };
  return {
    shares: [...weightByCountry.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50)
      .map(([country, weight]) => ({ country, share: Math.round(weight / total * 10000) / 10000 }))
      .filter((row) => row.share > 0),
    complete: true
  };
};

export const fetchBgpPrefixes = async (rawAsn) => {
  const asn = asnValue(rawAsn);
  if (!asn) throw new Error("Invalid ASN");
  const body = await fetchFromCloudflare("/radar/bgp/routes/pfx2as?origin=" + asn);
  const prefixes = normalizePrefixOrigins(body?.result);
  const geo = await buildCountryShares(prefixes);
  return {
    body: { prefixes, countries: geo.shares },
    complete: geo.complete
  };
};

export const buildTrafficMatrix = (serie) => {
  const timestamps = serie?.timestamps;
  const values = serie?.values;
  if (!Array.isArray(timestamps) || !Array.isArray(values)) return null;

  const sums = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const counts = Array.from({ length: 7 }, () => new Array(24).fill(0));
  let usable = 0;

  timestamps.forEach((timestamp, index) => {
    const value = Number.parseFloat(values[index]);
    const time = Date.parse(timestamp);
    if (!Number.isFinite(value) || !Number.isFinite(time)) return;
    const date = new Date(time);
    const day = (date.getUTCDay() + 6) % 7;
    sums[day][date.getUTCHours()] += value;
    counts[day][date.getUTCHours()] += 1;
    usable += 1;
  });

  if (usable < 7 * 24) return null;
  const means = sums.map((row, day) => row.map((sum, hour) => counts[day][hour] ? sum / counts[day][hour] : 0));
  const max = Math.max(...means.flat());
  if (max <= 0) return null;
  return means.map((row) => row.map((value) => Math.round(value / max * 1000) / 1000));
};

export const fetchCountryTraffic = async (country, humanOnly = false) => {
  if (!/^[A-Z]{2}$/.test(country)) throw new Error("Invalid country code");
  const path = "/radar/http/timeseries?location=" + country
    + (humanOnly ? "&botClass=LIKELY_HUMAN" : "")
    + "&dateRange=28d&aggInterval=1h";
  const body = await fetchFromCloudflare(path);
  return { trafficMatrix: buildTrafficMatrix(body?.result?.serie_0) };
};

const parseRadarDate = (value) => {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(/(?:Z|[+-][0-9]{2}:?[0-9]{2})$/.test(value) ? value : value + "Z");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const normalizeOutages = (entries) => (entries || []).map((entry) => ({
  kind: "outage",
  id: "o-" + entry.id,
  startDate: entry.startDate,
  endDate: entry.endDate || null,
  locations: (entry.locationsDetails || []).map((item) => item.code),
  asns: (entry.asnsDetails || []).map((item) => ({ asn: Number(item.asn), name: item.name })),
  origins: (entry.originsDetails || []).map((item) => ({ id: item.origin, name: item.name })),
  cause: entry.outage?.outageCause || "UNKNOWN",
  level: entry.outage?.outageType || null,
  description: entry.description || null,
  scope: entry.scope || null,
  linkedUrl: entry.linkedUrl || null
}));

const normalizeAnomalies = (entries) => (entries || []).map((entry) => ({
  kind: "anomaly",
  id: "a-" + entry.uuid,
  startDate: entry.startDate,
  endDate: entry.endDate || null,
  locations: entry.locationDetails?.code ? [entry.locationDetails.code] : [],
  asns: entry.asnDetails?.asn ? [{ asn: Number(entry.asnDetails.asn), name: entry.asnDetails.name }] : [],
  origins: entry.originDetails?.origin ? [{ id: entry.originDetails.origin, name: entry.originDetails.name }] : [],
  cause: null,
  level: null,
  description: null,
  scope: null,
  linkedUrl: null
}));

const normalizeHijacks = (result) => {
  const names = new Map((result?.asn_info || []).map((item) => [Number(item.asn), item.org_name || null]));
  const unique = new Map();
  for (const row of result?.events || []) {
    if ((row.confidence_score || 0) < HIJACK_MIN_CONFIDENCE
      || (row.peer_ip_count || 0) < HIJACK_MIN_PEERS
      || (row.tags || []).some((tag) => tag?.name === "asrel_sibling_origins")) continue;
    const prefixList = [...new Set((row.prefixes || []).filter((value) => typeof value === "string"))].slice(0, 3);
    const hijacker = Number(row.hijacker_asn);
    const event = {
      kind: "hijack",
      id: "h-" + row.id,
      startDate: parseRadarDate(row.min_hijack_ts),
      endDate: (row.on_going_count || 0) > 0 && !row.is_stale ? null : parseRadarDate(row.max_msg_ts || row.max_hijack_ts),
      locations: [...new Set((row.victim_countries || []).filter((code) => /^[A-Za-z]{2}$/.test(code)).map((code) => code.toUpperCase()))],
      asns: [...new Set((row.victim_asns || []).map(Number))].map((asn) => ({ asn, name: names.get(asn) || null })),
      origins: [],
      cause: null,
      level: null,
      description: null,
      scope: null,
      linkedUrl: null,
      hijacker: { asn: hijacker, name: names.get(hijacker) || null },
      prefixes: prefixList,
      prefixCount: (row.prefixes || []).length,
      peers: row.peer_ip_count || 0
    };
    if (event.startDate) unique.set(String(hijacker) + "|" + prefixList.join(","), event);
  }
  return [...unique.values()].sort((a, b) => b.peers - a.peers).slice(0, HIJACK_LIMIT);
};

const hasEventContent = (event) => (event.locations?.length || 0) + (event.asns?.length || 0)
  + (event.origins?.length || 0) > 0 || Boolean(event.description || event.scope || event.hijacker);

export const fetchOutages = async () => {
  const requests = [
    fetchFromCloudflare("/radar/annotations/outages?dateRange=30d&limit=50", { timeoutMs: OUTAGE_TIMEOUT_MS }),
    fetchFromCloudflare("/radar/traffic_anomalies?dateRange=30d&limit=100", { timeoutMs: OUTAGE_TIMEOUT_MS }),
    fetchFromCloudflare("/radar/bgp/hijacks/events?dateRange=30d&minConfidence=" + HIJACK_MIN_CONFIDENCE + "&per_page=1000", { timeoutMs: OUTAGE_TIMEOUT_MS })
  ];
  const settled = await Promise.allSettled(requests);
  const successful = settled.filter((item) => item.status === "fulfilled");
  if (!successful.length) throw new Error("All Cloudflare Radar outage feeds failed");

  const outages = settled[0].status === "fulfilled" ? normalizeOutages(settled[0].value?.result?.annotations) : [];
  const anomalies = settled[1].status === "fulfilled" ? normalizeAnomalies(settled[1].value?.result?.trafficAnomalies) : [];
  const hijacks = settled[2].status === "fulfilled" ? normalizeHijacks(settled[2].value?.result) : [];

  const duplicates = (anomaly) => outages.some((outage) => {
    const shares = anomaly.locations.some((code) => outage.locations.includes(code))
      || anomaly.asns.some((asn) => outage.asns.some((item) => item.asn === asn.asn))
      || anomaly.origins.some((origin) => outage.origins.some((item) => item.id === origin.id));
    return shares && Math.abs(Date.parse(anomaly.startDate) - Date.parse(outage.startDate)) <= DAY_MS;
  });

  const events = [...outages, ...anomalies.filter((event) => !duplicates(event)), ...hijacks]
    .filter(hasEventContent)
    .sort((a, b) => {
      const aOngoing = a.endDate === null;
      const bOngoing = b.endDate === null;
      if (aOngoing !== bOngoing) return aOngoing ? -1 : 1;
      return Date.parse(b.startDate) - Date.parse(a.startDate);
    })
    .slice(0, MAX_EVENTS);
  return { events, incomplete: successful.length < requests.length };
};

const cacheKeyForRadar = (view, query) => {
  const url = new URL("/_worker-cache/radar", RADAR_CACHE_HOST);
  url.searchParams.set("view", view);
  if (view === "asn" || view === "bgp-prefixes") url.searchParams.set("asn", String(query.asn));
  if (view === "country-traffic") {
    url.searchParams.set("country", String(query.country).toUpperCase());
    url.searchParams.set("human", query.human === "1" ? "1" : "0");
  }
  return new Request(url.toString(), { method: "GET" });
};

const readRadarCache = async (view, query) => {
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return null;
    const response = await cache.match(cacheKeyForRadar(view, query));
    return response ? await response.json() : null;
  } catch {
    return null;
  }
};

const writeRadarCache = async (view, query, payload, ttl) => {
  if (!ttl) return;
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return;
    await cache.put(cacheKeyForRadar(view, query), new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=" + ttl
      }
    }));
  } catch {
    // The Worker response must still succeed when Cache API writes fail.
  }
};

export const radarViewTtl = (view) => ({
  asn: 7 * 24 * 60 * 60,
  "bgp-prefixes": 7 * 24 * 60 * 60,
  "country-traffic": 30 * 24 * 60 * 60,
  outages: 15 * 60
}[view] || 0);

export default async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ error: "Method Not Allowed" });
  if (!hasRadarApiKey()) return res.status(503).json({ error: "CLOUDFLARE_API_KEY_MISSING" });

  const view = req.query.view;
  const query = req.query;
  const ttl = radarViewTtl(view);
  try {
    const cached = await readRadarCache(view, query);
    if (cached) {
      res.setHeader("Cache-Control", "public, max-age=" + ttl);
      return res.json(cached);
    }

    let payload;
    let cacheable = true;
    if (view === "asn") {
      const summary = await fetchAsnSummary(query.asn);
      payload = summary.summary;
      cacheable = summary.failedSegments.length === 0;
    } else if (view === "bgp-prefixes") {
      const result = await fetchBgpPrefixes(query.asn);
      payload = result.body;
      cacheable = result.complete;
    } else if (view === "country-traffic") {
      const country = String(query.country || "").toUpperCase();
      payload = await fetchCountryTraffic(country, query.human === "1");
    } else if (view === "outages") {
      const result = await fetchOutages();
      payload = { events: result.events };
      cacheable = !result.incomplete;
    } else {
      return res.status(400).json({ error: "Invalid Radar view" });
    }

    if (cacheable) await writeRadarCache(view, query, payload, ttl);
    const responseTtl = cacheable ? ttl : 0;
    res.setHeader("Cache-Control", responseTtl ? "public, max-age=" + responseTtl : "no-store");
    return res.json(payload);
  } catch (error) {
    console.error("Cloudflare Radar Worker request failed:", error);
    return res.status(502).json({ error: "CLOUDFLARE_RADAR_UNAVAILABLE" });
  }
};
