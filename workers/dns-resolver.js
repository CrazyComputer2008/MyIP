import { fetchUpstream } from "../common/fetch-with-timeout.js";
import { isValidDomain } from "../common/valid-ip.js";
import { DNS_RESOLVERS } from "../api/data/dns-resolvers.js";
import { DNS_RECORD_TYPE_SET, NAME_VALUED_TYPES } from "../common/dns-record-types.js";

const DNS_TIMEOUT_MS = 5000;
const SOA_TYPE = 6;
const DOH_RCODE = {
  1: { status: "malformed", code: "FORMERR" },
  2: { status: "servfail", code: "SERVFAIL" },
  3: { status: "nxdomain", code: "NXDOMAIN" },
  4: { status: "refused", code: "NOTIMP" },
  5: { status: "refused", code: "REFUSED" }
};

const failure = ({ status, code }) => ({ result: "N/A", status, code });
const withRootDot = (name) => name.endsWith(".") ? name : name + ".";

function recordsFor(data, type) {
  if (type !== "SOA") return data.Answer || [];
  const answers = (data.Answer || []).filter((record) => record.type === SOA_TYPE);
  return answers.length ? answers : (data.Authority || []).filter((record) => record.type === SOA_TYPE);
}

async function resolveDoh(hostname, type, server) {
  if (!server.doh) {
    return failure({ status: "unavailable", code: "DOH_UNSUPPORTED" });
  }

  let response;
  try {
    const url = server.doh + "name=" + encodeURIComponent(hostname) + "&type=" + encodeURIComponent(type);
    response = await fetchUpstream(url, {
      timeoutMs: DNS_TIMEOUT_MS,
      headers: { Accept: "application/dns-json" }
    });
  } catch (error) {
    return failure({
      status: error?.name === "AbortError" ? "timeout" : "unavailable",
      code: error?.name === "AbortError" ? "TIMEOUT" : "FETCH"
    });
  }

  if (!response.ok) {
    return failure({ status: "unavailable", code: "HTTP " + response.status });
  }

  let data;
  try {
    data = await response.json();
  } catch {
    return failure({ status: "malformed", code: "BADJSON" });
  }

  if (!data || typeof data !== "object" || !Number.isInteger(data.Status)
      || (data.Answer !== undefined && !Array.isArray(data.Answer))
      || (data.Authority !== undefined && !Array.isArray(data.Authority))) {
    return failure({ status: "malformed", code: "BADRESP" });
  }

  if (data.Status !== 0) {
    return failure(DOH_RCODE[data.Status] || { status: "unavailable", code: "RCODE " + data.Status });
  }

  const records = recordsFor(data, type);
  if (!records.every((record) => typeof record?.data === "string")) {
    return failure({ status: "malformed", code: "BADRESP" });
  }
  if (!records.length) {
    return failure({ status: "nodata", code: "NODATA" });
  }

  const result = records.map((record) =>
    NAME_VALUED_TYPES.has(type) ? withRootDot(record.data) : record.data
  );
  return { result, status: "ok" };
}

export default async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method Not Allowed" });
  }

  const { hostname, type } = req.query;
  if (typeof hostname !== "string" || !isValidDomain(hostname)) {
    return res.status(400).json({ error: "Invalid hostname" });
  }
  if (typeof type !== "string" || !DNS_RECORD_TYPE_SET.has(type)) {
    return res.status(400).json({ error: "Invalid DNS record type" });
  }

  const providers = DNS_RESOLVERS.filter((server) => server.doh);
  const results = await Promise.all(providers.map(async (server) => ({
    id: server.id,
    provider: server.name,
    country: server.country,
    type: "doh",
    ...await resolveDoh(hostname.toLowerCase(), type, server)
  })));

  return res.json({ hostname: hostname.toLowerCase(), results });
};
