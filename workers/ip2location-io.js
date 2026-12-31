import { modifyJsonForIp2Locationio } from "../api/ip2location-io.js";

const REQUEST_TIMEOUT_MS = 10000;

const getApiKeys = () =>
  String(process.env.IP2LOCATION_API_KEY || "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);

export default async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const ip = req.query.ip;
  if (typeof ip !== "string" || !ip) {
    return res.status(400).json({ error: "No IP address provided" });
  }

  const keys = getApiKeys();
  if (!keys.length) {
    return res.status(503).json({ error: "IP2LOCATION_API_KEY_MISSING" });
  }

  const key = keys[Math.floor(Math.random() * keys.length)];
  const url = new URL("https://api.ip2location.io/");
  url.searchParams.set("ip", ip);
  url.searchParams.set("format", "json");

  try {
    const response = await fetch(url, {
      headers: {
        Authorization: "Bearer " + key,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const noCredits = response.status === 402
        || response.status === 429
        || (response.status === 403 && /(quota|monthly|limit|exceed|credit)/i.test(body));

      return res.status(noCredits ? 429 : response.status >= 500 ? 503 : 502).json({
        error: noCredits ? "IP2LOCATION_QUOTA_EXCEEDED" : "IP2LOCATION_UPSTREAM_FAILED",
        message: "IP2Location.io returned HTTP " + response.status
      });
    }

    const data = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return res.status(502).json({ error: "IP2LOCATION_INVALID_RESPONSE" });
    }

    return res.json(modifyJsonForIp2Locationio(data));
  } catch (error) {
    console.error("IP2Location.io lookup failed:", error);
    return res.status(503).json({ error: "IP2LOCATION_UPSTREAM_UNAVAILABLE" });
  }
};
