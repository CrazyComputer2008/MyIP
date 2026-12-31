import { normalizeMacQuery, MAC_HEX_LENGTH } from "../common/mac-input.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MEMORY_CACHE_MS = 6 * 60 * 60 * 1000;
const REGISTRY_REFRESH_MS = 24 * 60 * 60 * 1000;
const IEEE_BASE = "https://standards-oui.ieee.org";

export const OUI_REGISTRIES = [
  { registry: "MA-L", file: "oui.csv", url: IEEE_BASE + "/oui/oui.csv", hexLength: 6, min: 28000 },
  { registry: "MA-M", file: "mam.csv", url: IEEE_BASE + "/oui28/mam.csv", hexLength: 7, min: 4500 },
  { registry: "MA-S", file: "oui36.csv", url: IEEE_BASE + "/oui36/oui36.csv", hexLength: 9, min: 5000 },
  { registry: "IAB", file: "iab.csv", url: IEEE_BASE + "/iab/iab.csv", hexLength: 9, min: 3200 },
  { registry: "CID", file: "cid.csv", url: IEEE_BASE + "/cid/cid.csv", hexLength: 6, min: 150 }
];

const HEX_LENGTHS = [...new Set(OUI_REGISTRIES.map(({ hexLength }) => hexLength))].sort((a, b) => b - a);
const CSV_HEADER = "Registry,Assignment,Organization Name,Organization Address";
const NA = "N/A";
const regionNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
const LETTERED_POSTCODE = new Set(["NL", "IT"]);

export const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") field += char;
  }

  if (quoted) throw new Error("CSV ends inside a quoted field");
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
};

const isCountryCode = (token) =>
  /^[A-Z]{2}$/.test(token || "") && Boolean(regionNames.of(token));
const hasDigit = (token) => /\d/.test(token || "");

export const countryFromAddress = (address) => {
  const tokens = String(address || "").trim().split(/\s+/).slice(-3);
  for (let i = 0; i < tokens.length - 1; i++) {
    if (!isCountryCode(tokens[i]) || !hasDigit(tokens[i + 1])) continue;
    const trailing = tokens.slice(i + 2).find(isCountryCode);
    return trailing && !LETTERED_POSTCODE.has(tokens[i]) ? trailing : tokens[i];
  }
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (isCountryCode(tokens[i])) return tokens[i];
  }
  return null;
};

export const parseRegistry = (text, spec) => {
  const rows = parseCsv(text.replace(/^\uFEFF/, ""));
  if (rows[0]?.join(",").trim() !== CSV_HEADER) {
    throw new Error(spec.registry + ": unexpected CSV header");
  }
  if (!text.endsWith("\n")) throw new Error(spec.registry + ": file ends mid-row (truncated)");

  const entries = [];
  for (const [rowRegistry, assignment, company, address] of rows.slice(1)) {
    const hex = (assignment || "").trim().toUpperCase();
    if (rowRegistry?.trim() !== spec.registry || hex.length !== spec.hexLength || !/^[0-9A-F]+$/.test(hex)) continue;
    const cleanAddress = (address || "").trim().replace(/\s+/g, " ");
    entries.push([hex, {
      registry: spec.registry,
      company: (company || "").trim(),
      address: cleanAddress,
      country: countryFromAddress(cleanAddress)
    }]);
  }
  if (entries.length < spec.min) {
    throw new Error(spec.registry + " has only " + entries.length + " assignments (expected at least " + spec.min + ")");
  }
  return entries;
};

export const readOuiRegistries = (texts) => {
  const blocks = new Map();
  for (const spec of OUI_REGISTRIES) {
    const text = texts[spec.file];
    if (typeof text !== "string") throw new Error("Missing IEEE registry " + spec.file);
    for (const [hex, block] of parseRegistry(text, spec)) blocks.set(hex, block);
  }
  return blocks;
};

export const macFlags = (hex) => {
  const firstOctet = parseInt(hex.slice(0, 2), 16);
  const isMulticast = (firstOctet & 0x01) === 0x01;
  const isLocal = (firstOctet & 0x02) === 0x02;
  return {
    isMulticast,
    isUnicast: !isMulticast,
    isLocal,
    isGlobal: !isLocal,
    isRand: isLocal && !isMulticast
  };
};

export const describeMac = (blocks, hex) => {
  const firstOctet = (parseInt(hex.slice(0, 2), 16) & 0xfe).toString(16).toUpperCase().padStart(2, "0");
  const key = firstOctet + hex.slice(2);
  let assignment = null;

  for (const length of HEX_LENGTHS) {
    if (key.length >= length && blocks.has(key.slice(0, length))) {
      assignment = key.slice(0, length);
      break;
    }
  }

  const block = assignment ? blocks.get(assignment) : null;
  const flags = macFlags(hex);
  if (!block) {
    return {
      success: true,
      found: false,
      macPrefix: hex.slice(0, 6).match(/.{1,2}/g).join(":"),
      company: NA,
      address: NA,
      country: NA,
      blockStart: NA,
      blockEnd: NA,
      blockSize: NA,
      blockType: NA,
      isPrivate: false,
      ...flags
    };
  }

  const shown = hex.slice(0, 2) + assignment.slice(2);
  const hostDigits = MAC_HEX_LENGTH - assignment.length;
  const pairs = (value) => value.match(/.{1,2}/g).join(":");
  return {
    success: true,
    found: true,
    macPrefix: pairs(shown),
    company: block.company || NA,
    address: block.address || NA,
    country: block.country || NA,
    blockStart: pairs(shown + "0".repeat(hostDigits)),
    blockEnd: pairs(shown + "F".repeat(hostDigits)),
    blockSize: 16 ** hostDigits,
    blockType: block.registry,
    isPrivate: block.company.toLowerCase() === "private",
    ...flags,
    isRand: flags.isRand && block.registry !== "CID"
  };
};

let cachedBlocks = null;
let cachedAt = 0;
let pendingLoad = null;

const readR2Registries = async (bucket) => {
  const objects = await Promise.all(OUI_REGISTRIES.map((spec) => bucket.get(spec.file)));
  if (objects.some((object) => !object)) return null;

  const texts = {};
  let oldestUpload = Infinity;
  for (let i = 0; i < objects.length; i++) {
    const object = objects[i];
    texts[OUI_REGISTRIES[i].file] = await object.text();
    const uploadedAt = new Date(object.uploaded).getTime();
    if (Number.isFinite(uploadedAt)) oldestUpload = Math.min(oldestUpload, uploadedAt);
  }

  return {
    texts,
    blocks: readOuiRegistries(texts),
    uploadedAt: oldestUpload === Infinity ? 0 : oldestUpload
  };
};

const downloadRegistries = async (bucket, fetchImpl) => {
  const entries = await Promise.all(OUI_REGISTRIES.map(async (spec) => {
    const response = await fetchImpl(spec.url, {
      headers: { Accept: "text/csv" },
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) {
      throw new Error("IEEE " + spec.registry + " download returned HTTP " + response.status);
    }
    const text = await response.text();
    const parsed = parseRegistry(text, spec);
    return { spec, text, parsed };
  }));

  await Promise.all(entries.map(({ spec, text }) => bucket.put(spec.file, text, {
    httpMetadata: { contentType: "text/csv; charset=utf-8" }
  })));

  const blocks = new Map();
  for (const { parsed } of entries) {
    for (const [hex, block] of parsed) blocks.set(hex, block);
  }
  return blocks;
};

export const getOuiBlocks = async (bucket, fetchImpl = fetch) => {
  if (!bucket) throw new Error("R2 binding MYIP_DATASETS is missing");
  if (cachedBlocks && Date.now() - cachedAt < MEMORY_CACHE_MS) return cachedBlocks;
  if (pendingLoad) return pendingLoad;

  pendingLoad = (async () => {
    let stored = null;
    let storedError = null;
    try {
      stored = await readR2Registries(bucket);
    } catch (error) {
      storedError = error;
    }

    const stale = !stored || !stored.uploadedAt || Date.now() - stored.uploadedAt > REGISTRY_REFRESH_MS;
    if (stale) {
      try {
        const fresh = await downloadRegistries(bucket, fetchImpl);
        cachedBlocks = fresh;
        cachedAt = Date.now();
        return fresh;
      } catch (error) {
        if (!stored) throw storedError || error;
        // Keep the last validated R2 snapshot available during an IEEE outage.
        console.warn("IEEE MAC registry refresh failed; serving the last validated R2 snapshot:", error.message);
      }
    }

    if (!stored) throw storedError || new Error("IEEE MAC registries are unavailable");
    cachedBlocks = stored.blocks;
    cachedAt = Date.now();
    return cachedBlocks;
  })();

  try {
    return await pendingLoad;
  } finally {
    pendingLoad = null;
  }
};

export const getOuiStorageStatus = async (bucket) => {
  if (!bucket) return { configured: false, ready: false, files: 0 };
  const results = await Promise.all(OUI_REGISTRIES.map((spec) => bucket.head(spec.file)));
  const files = results.filter(Boolean).length;
  return { configured: true, ready: files === OUI_REGISTRIES.length, files };
};

export const handleMacChecker = async (req, res, { bucket, fetchImpl = fetch } = {}) => {
  const raw = req.query?.mac;
  if (!raw) return res.status(400).json({ error: "No MAC address provided" });
  const hex = normalizeMacQuery(String(raw));
  if (!hex) return res.status(400).json({ error: "Invalid MAC address" });

  try {
    const blocks = await getOuiBlocks(bucket, fetchImpl);
    return res.json(describeMac(blocks, hex));
  } catch (error) {
    console.error("MAC checker Worker lookup failed:", error);
    return res.status(503).json({ error: "MAC database unavailable" });
  }
};
