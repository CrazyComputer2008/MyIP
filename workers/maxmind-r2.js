import { env } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { Reader } from "maxmind";
import { matchLocale } from "../common/locale-registry.js";

export const MAXMIND_CITY_OBJECT = "GeoLite2-City.mmdb";
export const MAXMIND_ASN_OBJECT = "GeoLite2-ASN.mmdb";
export const MAXMIND_COUNTRY_OBJECT = "GeoLite2-Country.mmdb";

const SUPPORTED_LANGS = ["de", "en", "es", "fr", "ja", "pt-BR", "ru", "zh-CN"];
const CACHE_TTL_MS = 60 * 60 * 1000;

let cachedReadersPromise = null;
let cacheExpiresAt = 0;

function unavailable(code, message) {
  const error = new Error(message);
  error.statusCode = 503;
  error.code = code;
  return error;
}

export function normalizeMaxMindLang(tag) {
  if (typeof tag !== "string") return "en";
  return matchLocale(tag.trim(), SUPPORTED_LANGS) ?? "en";
}

async function loadReaders(bucket) {
  const [cityObject, asnObject] = await Promise.all([
    bucket.get(MAXMIND_CITY_OBJECT),
    bucket.get(MAXMIND_ASN_OBJECT)
  ]);

  if (!cityObject || !asnObject) {
    const missing = [
      !cityObject ? MAXMIND_CITY_OBJECT : null,
      !asnObject ? MAXMIND_ASN_OBJECT : null
    ].filter(Boolean).join(", ");
    throw unavailable(
      "MAXMIND_OBJECT_MISSING",
      "Required MaxMind database object(s) missing from R2: " + missing
    );
  }

  try {
    const [cityBytes, asnBytes] = await Promise.all([
      cityObject.arrayBuffer(),
      asnObject.arrayBuffer()
    ]);

    return {
      city: new Reader(Buffer.from(cityBytes)),
      asn: new Reader(Buffer.from(asnBytes)),
      // Country data is optional and loaded lazily only if the City record
      // does not contain a country. This avoids permanently adding another
      // MMDB reader to the normal lookup memory footprint.
      bucket,
      countryReaderPromise: null
    };
  } catch (cause) {
    const error = unavailable(
      "MAXMIND_DATABASE_INVALID",
      "Could not open the required MaxMind databases stored in R2."
    );
    error.cause = cause;
    throw error;
  }
}

async function getCountryReader(readers) {
  if (!readers?.bucket) return null;
  if (!readers.countryReaderPromise) {
    const promise = (async () => {
      // Avoid even a Country object read on the normal path. The file is
      // fetched from R2 only if a City record lacks country data.
      const countryObject = await readers.bucket.get(MAXMIND_COUNTRY_OBJECT);
      if (!countryObject) return null;
      const bytes = await countryObject.arrayBuffer();
      const reader = new Reader(Buffer.from(bytes));
      const databaseType = reader?.metadata?.databaseType;
      if (databaseType !== "GeoLite2-Country") {
        throw new Error("R2 Country object is not a GeoLite2-Country database");
      }
      return reader;
    })();
    readers.countryReaderPromise = promise;
    promise.catch(() => {
      if (readers.countryReaderPromise === promise) {
        readers.countryReaderPromise = null;
      }
    });
  }
  return readers.countryReaderPromise;
}

/**
 * Read the private R2 objects lazily and keep the parsed readers in the
 * isolate for up to one hour. Replacing the R2 files takes effect after the
 * cache expires; no Worker redeployment is required.
 */
export async function getMaxMindReaders() {
  const bucket = env.MYIP_DATASETS;
  if (!bucket) {
    throw unavailable(
      "MAXMIND_R2_NOT_BOUND",
      "The MYIP_DATASETS R2 binding is not configured."
    );
  }

  if (!cachedReadersPromise || Date.now() >= cacheExpiresAt) {
    const promise = loadReaders(bucket);
    cachedReadersPromise = promise;
    cacheExpiresAt = Date.now() + CACHE_TTL_MS;

    promise.catch(() => {
      if (cachedReadersPromise === promise) {
        cachedReadersPromise = null;
        cacheExpiresAt = 0;
      }
    });
  }

  return cachedReadersPromise;
}

export function getMaxMindBuild(readers) {
  const buildEpoch = readers?.city?.metadata?.buildEpoch;
  return buildEpoch instanceof Date && !Number.isNaN(buildEpoch.getTime())
    ? buildEpoch.toISOString().slice(0, 10)
    : null;
}

export async function getMaxMindCountryRecord(readers, ip) {
  if (!readers?.countryObject) return null;
  try {
    const countryReader = await getCountryReader(readers);
    return countryReader?.get(ip) || null;
  } catch (error) {
    console.warn("MyIP optional MaxMind Country fallback unavailable:", error.message);
    return null;
  }
}

export function formatMaxMindResult(ip, lang, cityRecord, asnRecord, countryRecord = null) {
  const city = cityRecord || {};
  const asn = asnRecord || {};
  const countryFallback = countryRecord?.country || countryRecord?.registered_country || null;
  const country = city.country || countryFallback;
  const localized = (names) => names?.[lang] || names?.en || "N/A";

  return {
    ip,
    city: city.city ? localized(city.city.names) : "N/A",
    region: city.subdivisions?.[0] ? localized(city.subdivisions[0].names) : "N/A",
    country: country ? country.iso_code : "N/A",
    country_name: country ? localized(country.names) : "N/A",
    country_code: country ? country.iso_code : "N/A",
    latitude: city.location ? city.location.latitude : "N/A",
    longitude: city.location ? city.location.longitude : "N/A",
    asn: asn.autonomous_system_number ? `AS${asn.autonomous_system_number}` : "N/A",
    org: asn.autonomous_system_organization || "N/A"
  };
}

export async function lookupMaxMindR2(ip, lang) {
  const readers = await getMaxMindReaders();
  const normalizedLang = normalizeMaxMindLang(lang);
  const cityRecord = readers.city.get(ip);
  // GeoLite2-City already contains country data for normal records. Consult
  // the standalone Country edition only when the City record has no country.
  const countryRecord = cityRecord?.country
    ? null
    : await getMaxMindCountryRecord(readers, ip);

  return formatMaxMindResult(
    ip,
    normalizedLang,
    cityRecord,
    readers.asn.get(ip),
    countryRecord
  );
}

/**
 * Read only object metadata for feature availability. This keeps the UI from
 * selecting MaxMind before the required City and ASN database files have been uploaded.
 */
export async function getMaxMindStorageStatus() {
  const bucket = env.MYIP_DATASETS;
  if (!bucket) {
    return { configured: false, ready: false, reason: "R2 binding MYIP_DATASETS is missing" };
  }

  const [city, asn, country] = await Promise.all([
    bucket.head(MAXMIND_CITY_OBJECT),
    bucket.head(MAXMIND_ASN_OBJECT),
    bucket.head(MAXMIND_COUNTRY_OBJECT)
  ]);

  const describeObject = (object) => {
    if (!object) return { exists: false };
    const custom = object.customMetadata || {};
    return {
      exists: true,
      size: object.size,
      uploaded: object.uploaded instanceof Date ? object.uploaded.toISOString() : null,
      source: custom.sourcerepo || null,
      sourceCommit: custom.sourcecommit || null,
      buildEpoch: custom.buildepoch || null,
      sha256: custom.sha256 || null
    };
  };

  return {
    configured: true,
    ready: Boolean(city && asn),
    city: describeObject(city),
    country: describeObject(country),
    asn: describeObject(asn),
    countryFallbackReady: Boolean(country)
  };
}
