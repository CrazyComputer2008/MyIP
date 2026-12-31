import { fetchUpstream } from "../common/fetch-with-timeout.js";

const BASE_URL = "https://stat.ripe.net/data";
export const getRipeStatSourceApp = () => {
  const value = String(process.env.RIPESTAT_SOURCE_APP || "myip").trim();
  return /^[A-Za-z0-9_.-]{1,80}$/.test(value) ? value : "myip";
};

export async function fetchRipeStat(endpoint, resource, { timeoutMs = 8000, params = {} } = {}) {
  const url = new URL(BASE_URL + "/" + endpoint + "/data.json");
  url.searchParams.set("resource", String(resource));
  url.searchParams.set("sourceapp", getRipeStatSourceApp());
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const response = await fetchUpstream(url, { timeoutMs, headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error("RIPEstat " + endpoint + " returned HTTP " + response.status);
  const body = await response.json();
  if (!body || body.status !== "ok" || !body.data) throw new Error("RIPEstat " + endpoint + " returned an unsuccessful response");
  return body;
}

export const fetchRoutingHistory = (prefix, { timeoutMs = 25000, minPeersSeeing } = {}) =>
  fetchRipeStat("routing-history", prefix, {
    timeoutMs,
    params: minPeersSeeing == null ? {} : { min_peers_seeing: minPeersSeeing }
  });

export const fetchAsOverview = (asn, options = {}) =>
  fetchRipeStat("as-overview", "AS" + asn, { timeoutMs: options.timeoutMs ?? 4000 });

export const fetchAsnNeighbours = (asn, options = {}) =>
  fetchRipeStat("asn-neighbours", "AS" + asn, {
    timeoutMs: options.timeoutMs ?? 8000,
    params: options.params || { lod: 0 }
  });

export const extractOrgFromHolder = (holder) => {
  if (typeof holder !== "string" || !holder.trim()) return null;
  const text = holder.trim();
  const dash = text.indexOf(" - ");
  return dash > 0 ? text.slice(dash + 3).trim() : text;
};

export const resolveAsnOrgName = async (asn) => {
  try {
    const body = await fetchAsOverview(asn);
    return extractOrgFromHolder(body?.data?.holder);
  } catch {
    return null;
  }
};
