import { fetchAsnSummary, fetchBgpPrefixes, hasRadarApiKey } from "./cf-radar.js";
import { getAsnConnectivity } from "./asn-connectivity.js";
import { rdapAutnum } from "../server/rdap.js";
import { queryAsRank } from "../server/asrank.js";

const asnValue = (raw) => {
  const match = /^(?:AS)?([0-9]{1,10})$/i.exec(String(raw || "").trim());
  if (!match) return null;
  const asn = Number(match[1]);
  return Number.isSafeInteger(asn) && asn > 0 && asn <= 4294967295 ? asn : null;
};

const settleSection = async (loader) => {
  try {
    const value = await loader();
    if (value === null || value === undefined) return { status: "empty", data: null };
    return { status: "ok", data: value };
  } catch (error) {
    console.warn("ASN Profile section failed:", error);
    return { status: "error", data: null };
  }
};

export default async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ error: "Method Not Allowed" });
  const asn = asnValue(req.query.asn);
  if (!asn) return res.status(400).json({ error: "Invalid ASN" });
  if (!hasRadarApiKey()) return res.status(503).json({ error: "CLOUDFLARE_API_KEY_MISSING" });

  const tasks = {
    radar: () => fetchAsnSummary(asn),
    prefixes: () => fetchBgpPrefixes(asn),
    connectivity: () => getAsnConnectivity(asn),
    whois: () => rdapAutnum(asn),
    rank: () => queryAsRank(asn, { timeoutMs: 6000 })
  };
  const names = Object.keys(tasks);
  const settled = await Promise.all(names.map(async (name) => {
    try {
      const value = await tasks[name]();
      return { name, status: "ok", value };
    } catch (error) {
      console.warn("ASN Profile " + name + " section failed:", error);
      return { name, status: "error", value: null };
    }
  }));

  const body = {
    asn,
    status: {
      radar: "disabled",
      prefixes: "disabled",
      connectivity: "disabled",
      whois: "disabled",
      rank: "disabled",
      reputation: "disabled",
      peeringdb: "disabled"
    },
    incomplete: []
  };

  for (const section of settled) {
    body.status[section.name] = section.status;
    if (section.status !== "ok") {
      body[section.name] = null;
      continue;
    }

    if (section.name === "radar") {
      body.radar = section.value.summary;
      if (section.value.failedSegments.length) body.incomplete.push("radar");
    } else if (section.name === "prefixes") {
      body.prefixes = section.value.body;
      if (!section.value.complete) body.incomplete.push("prefixes");
    } else {
      body[section.name] = section.value;
    }
  }

  const liveStatuses = names.map((name) => body.status[name]);
  if (liveStatuses.every((status) => status === "error")) {
    return res.status(502).json({ error: "All ASN Profile sources failed", status: body.status });
  }

  const hasErrors = liveStatuses.includes("error") || body.incomplete.length > 0;
  res.setHeader("Cache-Control", hasErrors ? "public, max-age=3600" : "public, max-age=604800");
  return res.json(body);
};
