import { fetchUpstream } from "../common/fetch-with-timeout.js";
import { isValidDomain } from "../common/valid-ip.js";

const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DNS_TIMEOUT_MS = 6000;
const RECORD_LIMIT = 20;
const TEXT_LIMIT = 512;

const cleanRecord = (record) => ({
  type: Number.isInteger(record?.type) ? record.type : null,
  data: typeof record?.data === "string" ? record.data.slice(0, TEXT_LIMIT) : ""
});

export const normalizeTxt = (records) => (Array.isArray(records) ? records : [])
  .filter((record) => typeof record?.data === "string")
  .map((record) => {
    const raw = record.data.trim();
    const chunks = [...raw.matchAll(/"((?:\\.|[^"])*)"/g)].map((match) => match[1]);
    return (chunks.length ? chunks.join("") : raw).trim();
  })
  .filter(Boolean);

export const classifyTxt = (records, pattern) => {
  const matches = normalizeTxt(records).filter((value) => pattern.test(value));
  return {
    status: matches.length === 0 ? "missing" : matches.length === 1 ? "present" : "multiple",
    records: matches.slice(0, RECORD_LIMIT)
  };
};

export const classifyDnssec = (dnskey) => {
  if (dnskey?.status === "servfail") return "validation_error";
  if (dnskey?.status !== "ok" && dnskey?.status !== "nodata") return "unavailable";
  if (dnskey.status === "nodata") return "unsigned";
  return dnskey.ad === true ? "validated" : "unvalidated";
};

const DNS_STATUS = {
  1: "formerr",
  2: "servfail",
  3: "nxdomain",
  4: "not_implemented",
  5: "refused"
};

const resolve = async (name, type) => {
  const url = new URL(DOH_ENDPOINT);
  url.searchParams.set("name", name);
  url.searchParams.set("type", type);
  url.searchParams.set("do", "true");

  try {
    const response = await fetchUpstream(url, {
      timeoutMs: DNS_TIMEOUT_MS,
      headers: { Accept: "application/dns-json" }
    });
    if (!response.ok) {
      return { status: "unavailable", code: "HTTP_" + response.status, records: [], ad: false };
    }

    const data = await response.json();
    if (!data || !Number.isInteger(data.Status)
      || (data.Answer !== undefined && !Array.isArray(data.Answer))) {
      return { status: "malformed", code: "BAD_RESPONSE", records: [], ad: false };
    }

    const status = data.Status === 0
      ? (Array.isArray(data.Answer) && data.Answer.length ? "ok" : "nodata")
      : (DNS_STATUS[data.Status] || "unavailable");

    return {
      status,
      code: data.Status,
      ad: data.AD === true,
      records: (Array.isArray(data.Answer) ? data.Answer : [])
        .slice(0, RECORD_LIMIT)
        .map(cleanRecord)
        .filter((record) => record.data)
    };
  } catch (error) {
    return {
      status: error?.name === "AbortError" ? "timeout" : "unavailable",
      code: error?.name === "AbortError" ? "TIMEOUT" : "FETCH_FAILED",
      records: [],
      ad: false
    };
  }
};

const values = (result) => result.records.map((record) => record.data);

export default async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const rawDomain = req.query.domain;
  if (typeof rawDomain !== "string" || !isValidDomain(rawDomain)) {
    return res.status(400).json({ error: "Invalid domain" });
  }
  const domain = rawDomain.toLowerCase().replace(/\.$/, "");

  const rawSelector = req.query.dkimSelector;
  let selector = null;
  if (rawSelector !== undefined && rawSelector !== "") {
    if (typeof rawSelector !== "string" || !/^[A-Za-z0-9_-]{1,63}$/.test(rawSelector)) {
      return res.status(400).json({ error: "Invalid DKIM selector" });
    }
    selector = rawSelector;
  }

  const names = {
    a: [domain, "A"],
    aaaa: [domain, "AAAA"],
    ns: [domain, "NS"],
    mx: [domain, "MX"],
    caa: [domain, "CAA"],
    txt: [domain, "TXT"],
    dnskey: [domain, "DNSKEY"],
    dmarc: ["_dmarc." + domain, "TXT"],
    mtaSts: ["_mta-sts." + domain, "TXT"],
    tlsRpt: ["_smtp._tls." + domain, "TXT"]
  };

  if (selector) names.dkim = [selector + "._domainkey." + domain, "TXT"];

  const entries = await Promise.all(
    Object.entries(names).map(async ([key, [name, type]]) => [key, await resolve(name, type)])
  );
  const results = Object.fromEntries(entries);
  const allFailed = Object.values(results).every((result) =>
    ["unavailable", "timeout", "malformed"].includes(result.status)
  );
  if (allFailed) {
    return res.status(502).json({ error: "DNS_LOOKUP_UNAVAILABLE" });
  }

  const spf = classifyTxt(results.txt.records, /^v=spf1\b/i);
  const dmarc = classifyTxt(results.dmarc.records, /^v=DMARC1\b/i);
  const dkim = selector
    ? classifyTxt(results.dkim.records, /(?:^|;)\\s*(?:v=DKIM1\\b|p=)/i)
    : { status: "not_checked", records: [] };
  const mtaSts = classifyTxt(results.mtaSts.records, /^v=STSv1\b/i);
  const tlsRpt = classifyTxt(results.tlsRpt.records, /^v=TLSRPTv1\b/i);

  const dmarcRecord = dmarc.records[0] || "";
  const policy = /(?:^|;)\s*p\s*=\s*(none|quarantine|reject)\b/i.exec(dmarcRecord)?.[1]?.toLowerCase() || null;

  return res.json({
    domain,
    source: { name: "Cloudflare DNS", url: "https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/" },
    dnssec: {
      status: classifyDnssec(results.dnskey),
      validatedAnswer: results.dnskey.ad === true,
      hasDnskey: results.dnskey.records.length > 0
    },
    records: {
      A: values(results.a),
      AAAA: values(results.aaaa),
      NS: values(results.ns),
      MX: values(results.mx),
      CAA: values(results.caa)
    },
    mail: {
      spf,
      dmarc: { ...dmarc, policy },
      dkim: { ...dkim, selector },
      mtaSts,
      tlsRpt
    },
    checkedAt: new Date().toISOString()
  });
};
