import { isUsablePublicIP } from "../common/valid-ip.js";
import { BULK_LOOKUP_MAX_IPS } from "../common/bulk-lookup-limits.js";
import {
  getMaxMindReaders,
  getMaxMindBuild,
  normalizeMaxMindLang,
  formatMaxMindResult,
  getMaxMindCountryRecord
} from "./maxmind-r2.js";

const MAX_IP_LENGTH = 45;
const MAX_LANG_LENGTH = 35;

const orNull = (value) =>
  value === undefined || value === null || value === "N/A" || value === "" ? null : value;

const compactResult = (ip, data) => ({
  ip,
  country: orNull(data.country_code),
  city: orNull(data.city),
  region: orNull(data.region),
  latitude: orNull(data.latitude),
  longitude: orNull(data.longitude),
  asn: orNull(data.asn),
  org: orNull(data.org)
});

const isCleanIP = (ip) =>
  typeof ip === "string" &&
  ip.length <= MAX_IP_LENGTH &&
  isUsablePublicIP(ip);

export default async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const { ips, lang } = req.body ?? {};

  if (!Array.isArray(ips) || ips.length === 0 || ips.length > BULK_LOOKUP_MAX_IPS) {
    return res.status(400).json({
      error: `ips must be an array of 1-${BULK_LOOKUP_MAX_IPS} IPs`
    });
  }

  if (!ips.every(isCleanIP)) {
    return res.status(400).json({ error: "ips must all be public IPs" });
  }

  if (new Set(ips).size !== ips.length) {
    return res.status(400).json({ error: "ips must not repeat" });
  }

  if (lang !== undefined && (typeof lang !== "string" || lang.length > MAX_LANG_LENGTH)) {
    return res.status(400).json({ error: "Invalid lang" });
  }

  try {
    const readers = await getMaxMindReaders();
    const normalizedLang = normalizeMaxMindLang(lang);
    const results = [];

    for (const ip of ips) {
      try {
        const cityRecord = readers.city.get(ip);
        const countryRecord = cityRecord?.country
          ? null
          : await getMaxMindCountryRecord(readers, ip);
        const data = formatMaxMindResult(
          ip,
          normalizedLang,
          cityRecord,
          readers.asn.get(ip),
          countryRecord
        );
        results.push(compactResult(ip, data));
      } catch (error) {
        console.error("Bulk MaxMind lookup failed for an IP:", error);
      }
    }

    return res.json({
      source: { id: "maxmind", build: getMaxMindBuild(readers) },
      results
    });
  } catch (error) {
    console.error("Bulk MaxMind lookup unavailable:", error);
    return res.status(error.statusCode || 503).json({
      error: error.code || "MAXMIND_UNAVAILABLE",
      message: error.message
    });
  }
};
