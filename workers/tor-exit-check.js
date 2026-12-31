import { fetchUpstream } from "../common/fetch-with-timeout.js";
import { isValidIPv4, isUsablePublicIP } from "../common/valid-ip.js";

const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

export const reverseIPv4ForTorDns = (ip) => {
  if (!isValidIPv4(ip) || !isUsablePublicIP(ip)) return null;
  return ip.split(".").reverse().join(".") + ".dnsel.torproject.org";
};

export const classifyTorDnsAnswer = (answer) => {
  if (!answer || !Array.isArray(answer.Answer)) return "unavailable";
  if (answer.Status === 3) return "not_listed";
  if (answer.Status !== 0) return "unavailable";
  return answer.Answer.some((record) => record?.type === 1 && record?.data === "127.0.0.2")
    ? "listed"
    : answer.Answer.length === 0 ? "not_listed" : "unavailable";
};

const queryDns = async (name, type) => {
  const url = new URL(DOH_ENDPOINT);
  url.searchParams.set("name", name);
  url.searchParams.set("type", type);
  try {
    const response = await fetchUpstream(url, {
      timeoutMs: 6000,
      headers: { Accept: "application/dns-json" }
    });
    if (!response.ok) return null;
    const answer = await response.json();
    return answer && Number.isInteger(answer.Status) ? answer : null;
  } catch {
    return null;
  }
};

export default async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const ip = req.query.ip;
  const queryName = reverseIPv4ForTorDns(ip);
  if (!queryName) {
    return res.status(400).json({ error: "Tor exit DNS lookup requires a public IPv4 address" });
  }

  const [a, txt] = await Promise.all([
    queryDns(queryName, "A"),
    queryDns(queryName, "TXT")
  ]);
  const status = classifyTorDnsAnswer(a);

  if (status === "unavailable") {
    return res.status(502).json({ error: "TOR_DNSEL_UNAVAILABLE" });
  }

  const fingerprints = status === "listed" && Array.isArray(txt?.Answer)
    ? txt.Answer
      .filter((record) => record?.type === 16 && typeof record.data === "string")
      .map((record) => record.data.replace(/^"|"$/g, ""))
      .filter((value) => /^[A-F0-9]{40}$/i.test(value))
      .slice(0, 10)
    : [];

  return res.json({
    ip,
    status,
    fingerprints,
    source: { name: "The Tor Project TorDNSEL", url: "https://blog.torproject.org/changes-tor-exit-list-service/" },
    checkedAt: new Date().toISOString()
  });
};
