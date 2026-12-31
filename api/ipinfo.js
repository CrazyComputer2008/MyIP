// Optional IPinfo.io geolocation source. Supports the current key name and
// the legacy token name; multiple comma-separated tokens rotate per request.
import { makeGeoHandler } from "../server/geo-handler.js";
import { pickRandomApiKey } from "../common/api-keys.js";

export const getIpInfoKeys = () =>
  pickRandomApiKey(process.env.IPINFO_API_KEY, process.env.IPINFO_API_TOKEN);

export const isConfigured = () => Boolean(getIpInfoKeys());

const asnAndOrg = (value) => {
  if (typeof value !== "string") return { asn: "N/A", org: "N/A" };
  const match = /^(AS[0-9]+)[ ]*(.*)$/i.exec(value.trim());
  return match
    ? { asn: match[1].toUpperCase(), org: match[2] || "N/A" }
    : { asn: "N/A", org: value.trim() || "N/A" };
};

export const modifyJsonForIpInfo = (json) => {
  const [latitude, longitude] = typeof json.loc === "string" ? json.loc.split(",") : [];
  const { asn, org } = asnAndOrg(json.org);
  return {
    ip: json.ip || "N/A",
    city: json.city || "N/A",
    region: json.region || "N/A",
    country: json.country || "N/A",
    country_name: json.country_name || json.country || "N/A",
    country_code: json.country || "N/A",
    latitude: latitude !== undefined && Number.isFinite(Number(latitude)) ? Number(latitude) : "N/A",
    longitude: longitude !== undefined && Number.isFinite(Number(longitude)) ? Number(longitude) : "N/A",
    asn,
    org,
  };
};

const buildUrl = (req) => {
  const token = getIpInfoKeys();
  if (!token) throw new Error("IPINFO_API_KEY_MISSING");
  const url = new URL("https://ipinfo.io/" + encodeURIComponent(req.query.ip) + "/json");
  url.searchParams.set("token", token);
  return url.toString();
};

export default makeGeoHandler({
  name: "ipinfo",
  buildUrl,
  normalize: modifyJsonForIpInfo,
});
