import { fetchUpstream } from "../common/fetch-with-timeout.js";
import { parseApiKeys } from "../common/api-keys.js";
import { Buffer } from "node:buffer";

const LANGUAGE_TAG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,4}){0,2}$/;
const MAP_URL = "https://maps.googleapis.com/maps/api/staticmap";

const DARK_STYLES = [
  "feature:all|element:geometry.fill|color:0x242f3e",
  "feature:all|element:labels.text.stroke|color:0x242f3e",
  "feature:all|element:labels.text.fill|color:0x746855",
  "feature:administrative.locality|element:labels.text.fill|color:0xd59563",
  "feature:poi|element:labels.text.fill|color:0xd59563",
  "feature:poi.park|element:geometry|color:0x263c3f",
  "feature:poi.park|element:labels.text.fill|color:0x6b9a76",
  "feature:road|element:geometry|color:0x38414e",
  "feature:road|element:geometry.stroke|color:0x212a37",
  "feature:road|element:labels.text.fill|color:0x9ca5b3",
  "feature:road.highway|element:geometry|color:0x746855",
  "feature:road.highway|element:geometry.stroke|color:0x1f2835",
  "feature:road.highway|element:labels.text.fill|color:0xf3d19c",
  "feature:transit|element:geometry|color:0x2f3948",
  "feature:transit.station|element:labels.text.fill|color:0xd59563",
  "feature:water|element:geometry|color:0x17263c",
  "feature:water|element:labels.text.fill|color:0x515c6d"
];

const validCoordinate = (value, min, max) => {
  if (typeof value !== "string" || !/^-?\d+(\.\d+)?$/.test(value)) return false;
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max;
};

const pickKey = () => {
  const keys = parseApiKeys(process.env.GOOGLE_MAP_API_KEY);
  return keys.length ? keys[Math.floor(Math.random() * keys.length)] : null;
};

export default async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ error: "Method Not Allowed" });

  const { latitude, longitude, language, CanvasMode } = req.query;
  if (!validCoordinate(latitude, -90, 90)
    || !validCoordinate(longitude, -180, 180)
    || typeof language !== "string"
    || !LANGUAGE_TAG.test(language)) {
    return res.status(400).json({ error: "Invalid request" });
  }

  const apiKey = pickKey();
  if (!apiKey) return res.status(503).json({ error: "GOOGLE_MAP_API_KEY_MISSING" });

  const url = new URL(MAP_URL);
  url.searchParams.set("center", latitude + "," + longitude);
  url.searchParams.set("markers", "color:blue|" + latitude + "," + longitude);
  url.searchParams.set("scale", "2");
  url.searchParams.set("zoom", "3");
  url.searchParams.set("maptype", "roadmap");
  url.searchParams.set("language", language);
  url.searchParams.set("format", "jpg");
  url.searchParams.set("size", "640x320");
  url.searchParams.set("key", apiKey);
  if (CanvasMode === "Dark") {
    for (const style of DARK_STYLES) url.searchParams.append("style", style);
  }

  try {
    const response = await fetchUpstream(url, { timeoutMs: 10000 });
    if (!response.ok) {
      return res.status(response.status >= 500 ? 503 : 502)
        .json({ error: "Google Maps Static API returned HTTP " + response.status });
    }

    const contentType = response.headers.get("content-type") || "image/jpeg";
    if (!contentType.toLowerCase().startsWith("image/")) {
      return res.status(502).json({ error: "Google Maps returned a non-image response" });
    }

    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > 2 * 1024 * 1024) {
      return res.status(502).json({ error: "Google Maps returned an invalid image size" });
    }

    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    return res.status(200).end(Buffer.from(bytes));
  } catch (error) {
    console.error("Google Maps Worker API error:", error);
    return res.status(503).json({ error: "GOOGLE_MAP_UNAVAILABLE" });
  }
};
