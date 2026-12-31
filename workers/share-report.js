import { fetchUpstream } from "../common/fetch-with-timeout.js";
import { validateReport, REPORT_TTL_DAYS, REPORT_MAX_BYTES } from "../common/report-schema.js";

const kvConfig = () => {
  const apiKey = String(process.env.CLOUDFLARE_API_KEY || process.env.CLOUDFLARE_API || "").trim();
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const namespaceId = String(process.env.CLOUDFLARE_KV_NAMESPACE_ID || "").trim();
  if (!apiKey || !accountId || !namespaceId) return null;
  return { apiKey, accountId, namespaceId };
};

export const isReportSharingConfigured = () => kvConfig() !== null;

export const normalizeReportTtlDays = (ttlDays) =>
  REPORT_TTL_DAYS.includes(Number(ttlDays)) ? Number(ttlDays) : REPORT_TTL_DAYS[0];

const reportId = () => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const kvValueUrl = ({ accountId, namespaceId }, id, query = "") =>
  "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(accountId)
  + "/storage/kv/namespaces/" + encodeURIComponent(namespaceId)
  + "/values/" + encodeURIComponent(id) + query;

const detail = async (response) => (await response.text().catch(() => "")).slice(0, 300);

export const createReport = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ message: "Method Not Allowed" });
  const config = kvConfig();
  if (!config) return res.status(503).json({ error: "Report sharing is not configured" });

  const { report, ttlDays } = req.body ?? {};
  const validation = validateReport(report);
  if (!validation.ok) return res.status(400).json({ error: "Invalid report", details: validation.errors });

  const serialized = JSON.stringify(report);
  if (new TextEncoder().encode(serialized).byteLength > REPORT_MAX_BYTES) {
    return res.status(413).json({ error: "Report too large" });
  }

  try {
    const id = reportId();
    const ttlSeconds = normalizeReportTtlDays(ttlDays) * 24 * 60 * 60;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    const form = new FormData();
    form.append("value", JSON.stringify({ expiresAt, report }));
    form.append("metadata", "{}");

    const response = await fetchUpstream(
      kvValueUrl(config, id, "?expiration_ttl=" + ttlSeconds),
      {
        method: "PUT",
        headers: { Authorization: "Bearer " + config.apiKey },
        body: form,
        timeoutMs: 12000
      }
    );
    if (!response.ok) {
      throw new Error("Cloudflare KV write returned HTTP " + response.status + ": " + await detail(response));
    }
    return res.status(201).json({ id, expiresAt });
  } catch (error) {
    console.error("Report share create failed:", error);
    return res.status(502).json({ error: "REPORT_STORE_FAILED" });
  }
};

export const getReport = async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ message: "Method Not Allowed" });
  const config = kvConfig();
  if (!config) return res.status(503).json({ error: "Report sharing is not configured" });

  const id = req.params.id;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(id)) {
    return res.status(400).json({ error: "Invalid report id" });
  }

  try {
    const response = await fetchUpstream(kvValueUrl(config, id), {
      headers: { Authorization: "Bearer " + config.apiKey },
      timeoutMs: 10000
    });
    if (response.status === 404) return res.status(404).json({ error: "Report not found or expired" });
    if (!response.ok) {
      throw new Error("Cloudflare KV read returned HTTP " + response.status + ": " + await detail(response));
    }
    const body = JSON.parse(await response.text());
    if (!body || typeof body !== "object" || !body.report || typeof body.expiresAt !== "string") {
      throw new Error("Stored report has an invalid shape");
    }
    const validation = validateReport(body.report);
    if (!validation.ok) throw new Error("Stored report failed schema validation");
    return res.status(200).json(body);
  } catch (error) {
    console.error("Report share read failed:", error);
    return res.status(502).json({ error: "REPORT_READ_FAILED" });
  }
};
