import { fetchRoutingHistory, resolveAsnOrgName } from "./ripestat.js";

const MIN_PREFIX = { v4: 8, v6: 19 };
const MIN_PEERS = 30;
const prefixLength = (prefix) => Number.parseInt(String(prefix || "").split("/")[1], 10);

const summarizeOrigin = (entry, minLength) => {
  const prefixes = (entry.prefixes || []).filter((item) => prefixLength(item.prefix) >= minLength);
  const timelines = prefixes.flatMap((item) => item.timelines || []);
  if (!timelines.length) return null;

  let firstSeen = timelines[0].starttime;
  let lastSeen = timelines[0].endtime;
  let maxPeers = 0;
  for (const item of timelines) {
    if (item.starttime < firstSeen) firstSeen = item.starttime;
    if (item.endtime > lastSeen) lastSeen = item.endtime;
    maxPeers = Math.max(maxPeers, item.full_peers_seeing || 0);
  }
  if (maxPeers < MIN_PEERS) return null;

  return {
    asn: String(entry.origin),
    org: null,
    firstSeen,
    lastSeen,
    peers: Math.round(maxPeers),
    prefixes: prefixes.map((item) => item.prefix)
  };
};

export default async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ error: "Method Not Allowed" });
  const prefix = req.query.prefix;
  if (typeof prefix !== "string" || !/^[0-9a-f:.]+\/[0-9]{1,3}$/i.test(prefix)) {
    return res.status(400).json({ error: "Invalid prefix" });
  }
  const family = prefix.includes(":") ? "v6" : "v4";
  try {
    const body = await fetchRoutingHistory(prefix, { minPeersSeeing: MIN_PEERS });
    const history = (body?.data?.by_origin || [])
      .map((entry) => summarizeOrigin(entry, MIN_PREFIX[family]))
      .filter(Boolean)
      .sort((a, b) => (b.lastSeen || "").localeCompare(a.lastSeen || ""));
    const max = history.reduce((value, row) => Math.max(value, row.peers), 0);
    const names = await Promise.all([...new Set(history.map((row) => row.asn))].slice(0, 30)
      .map(async (asn) => [asn, await resolveAsnOrgName(asn)]));
    const namesByAsn = Object.fromEntries(names);
    for (const row of history) {
      row.peersPct = max > 0 ? Math.round(row.peers / max * 100) : 0;
      row.org = namesByAsn[row.asn] || null;
    }
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.json({ prefix, history });
  } catch (error) {
    console.warn("RIPEstat ASN history failed:", error);
    return res.status(error?.name === "AbortError" ? 504 : 502).json({
      error: error?.name === "AbortError" ? "Upstream timeout" : "RIPESTAT_UNAVAILABLE"
    });
  }
};
