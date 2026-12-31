import { fetchAsnNeighbours, resolveAsnOrgName } from "./ripestat.js";

// Keep name-enrichment subrequests well below the Workers Free per-invocation budget.\nconst MAX_NEIGHBOURS = 24;
const numberOrZero = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;

export const getAsnConnectivity = async (asn) => {
  const body = await fetchAsnNeighbours(asn, { params: { lod: 0 } });
  const data = body.data || {};
  const rows = Array.isArray(data.neighbours) ? data.neighbours : [];
  const selected = rows
    .filter((row) => Number.isSafeInteger(Number(row.asn)) && Number(row.asn) > 0)
    .sort((a, b) => numberOrZero(b.power) - numberOrZero(a.power))
    .slice(0, MAX_NEIGHBOURS);

  const names = await Promise.all([...new Set(selected.map((row) => Number(row.asn)))]
    .map(async (neighbor) => [neighbor, await resolveAsnOrgName(neighbor)]));
  const nameByAsn = Object.fromEntries(names);

  const nodes = [{ asn, type: "origin", name: null }];
  const edges = [];
  const lists = { providers: [], peers: [], customers: [] };

  for (const row of selected) {
    const neighbor = Number(row.asn);
    const type = String(row.type || "").toLowerCase();
    const name = nameByAsn[neighbor] || null;
    nodes.push({ asn: neighbor, type: "intermediate", name });
    if (type === "left") {
      edges.push({ from: asn, to: neighbor, kind: "transit" });
      lists.providers.push({ asn: neighbor, name });
    } else if (type === "right") {
      edges.push({ from: neighbor, to: asn, kind: "transit" });
      lists.customers.push({ asn: neighbor, name });
    } else {
      edges.push({ from: asn, to: neighbor, kind: "peering" });
      lists.peers.push({ asn: neighbor, name });
    }
  }

  const counts = data.neighbour_counts || {};
  const neighbours = {
    counts: {
      providers: numberOrZero(counts.left),
      peers: numberOrZero(counts.uncertain),
      customers: numberOrZero(counts.right)
    },
    ...lists
  };

  return { origin: String(asn), nodes, edges, neighbours };
};

export default async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ error: "Method Not Allowed" });
  const raw = req.query.asn;
  const match = /^(?:AS)?([0-9]{1,10})$/i.exec(String(raw || "").trim());
  const asn = match ? Number(match[1]) : 0;
  if (!Number.isSafeInteger(asn) || asn < 1 || asn > 4294967295) {
    return res.status(400).json({ error: "Invalid ASN" });
  }
  try {
    const body = await getAsnConnectivity(asn);
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.json(body);
  } catch (error) {
    console.warn("RIPEstat ASN connectivity failed:", error);
    return res.status(502).json({ error: "RIPESTAT_UNAVAILABLE" });
  }
};
