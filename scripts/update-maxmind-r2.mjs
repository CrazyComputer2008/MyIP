/**
 * Scheduled GitHub Actions updater for MaxMind databases stored in Cloudflare R2.
 *
 * City is sourced from wp-statistics/GeoLite2-City (the exact repository requested).
 * Country and ASN are refreshed from MaxMind's official GeoLite2 download endpoint.
 * MAXMIND_LICENSE_KEY is required and is read only from GitHub Actions Secrets.
 *
 * Required environment:
 *   CLOUDFLARE_ACCOUNT_ID
 *   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (R2 S3 API credentials)
 *   MAXMIND_RUNTIME_DIR (directory whose node_modules contains maxmind)
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { spawnSync } from "node:child_process";

const BUCKET = "myip-datasets";
const CITY_REPO = "wp-statistics/GeoLite2-City";
const CITY_FILE = "GeoLite2-City.mmdb";
const CITY_ARCHIVE = "GeoLite2-City.mmdb.gz";
const ASN_FILE = "GeoLite2-ASN.mmdb";
const ASN_ARCHIVE = "GeoLite2-ASN.tar.gz";
const COUNTRY_FILE = "GeoLite2-Country.mmdb";
const COUNTRY_ARCHIVE = "GeoLite2-Country.tar.gz";
const GITHUB_API = "https://api.github.com";
const MAXMIND_DOWNLOAD = "https://download.maxmind.com/app/geoip_download";

const MIN_SIZE = {
  [CITY_FILE]: 20 * 1024 * 1024,
  [ASN_FILE]: 1 * 1024 * 1024,
  [COUNTRY_FILE]: 1 * 1024 * 1024,
};
const MAX_SIZE = 256 * 1024 * 1024;

const required = (name) => {
  const value = process.env[name];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Required GitHub Actions variable/secret is missing: " + name);
  }
  return value.trim();
};

const accountId = required("CLOUDFLARE_ACCOUNT_ID");
const awsAccessKeyId = required("AWS_ACCESS_KEY_ID");
const awsSecretAccessKey = required("AWS_SECRET_ACCESS_KEY");
const endpoint = "https://" + accountId + ".r2.cloudflarestorage.com";
const maxmindRuntimeDir = required("MAXMIND_RUNTIME_DIR");
const requireFromRuntime = createRequire(join(maxmindRuntimeDir, "package.json"));
const { Reader } = requireFromRuntime("maxmind");

const awsEnv = {
  ...process.env,
  AWS_ACCESS_KEY_ID: awsAccessKeyId,
  AWS_SECRET_ACCESS_KEY: awsSecretAccessKey,
  AWS_DEFAULT_REGION: "auto",
};

function runAws(args, { allowMissing = false } = {}) {
  const result = spawnSync("aws", args, {
    encoding: "utf8",
    env: awsEnv,
    maxBuffer: 8 * 1024 * 1024,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    if (allowMissing && /404|NoSuchKey|Not Found|does not exist/i.test(detail)) return null;
    throw new Error("AWS CLI R2 operation failed: " + (detail || "exit " + result.status));
  }
  return result.stdout.trim();
}

function readR2Metadata(objectKey) {
  const output = runAws([
    "s3api", "head-object",
    "--bucket", BUCKET,
    "--key", objectKey,
    "--endpoint-url", endpoint,
    "--region", "auto",
    "--output", "json",
  ], { allowMissing: true });

  if (!output) return null;
  try {
    return JSON.parse(output).Metadata || {};
  } catch {
    throw new Error("Could not parse R2 metadata for " + objectKey);
  }
}

async function downloadToFile(url, destination, headers = {}, label = "database") {
  const response = await fetch(url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });

  if (!response.ok || !response.body) {
    // Do not include the URL or response body: MaxMind's legacy download URL
    // contains the license key in its query string.
    throw new Error("Download failed for " + label + " with HTTP " + response.status);
  }

  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: "w" }));
}

async function getMaxMindLastModified(url) {
  const response = await fetch(url, {
    method: "HEAD",
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new Error("MaxMind update check failed with HTTP " + response.status);
  }

  const value = response.headers.get("last-modified");
  if (!value) return null;

  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

async function decompressGzip(source, destination) {
  await pipeline(
    createReadStream(source),
    createGunzip(),
    createWriteStream(destination, { flags: "w" }),
  );
}

async function findFile(directory, fileName) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isFile() && entry.name === fileName) return entryPath;
    if (entry.isDirectory()) {
      const found = await findFile(entryPath, fileName);
      if (found) return found;
    }
  }
  return null;
}

async function validateDatabase(filePath, expectedType) {
  const fileStat = await stat(filePath);
  const databaseFile = expectedType === "GeoLite2-City"
    ? CITY_FILE
    : expectedType === "GeoLite2-Country"
      ? COUNTRY_FILE
      : ASN_FILE;
  const minimum = MIN_SIZE[databaseFile];
  if (fileStat.size < minimum || fileStat.size > MAX_SIZE) {
    throw new Error(
      expectedType + " database has unexpected size " + fileStat.size + " bytes",
    );
  }

  const bytes = await readFile(filePath);
  let reader;
  try {
    reader = new Reader(bytes);
  } catch (error) {
    throw new Error(expectedType + " is not a valid MaxMind DB: " + error.message);
  }

  const metadata = reader.metadata || {};
  const actualType = metadata.databaseType || metadata.database_type;
  if (actualType !== expectedType) {
    throw new Error(
      "Expected " + expectedType + " but received " + String(actualType || "unknown"),
    );
  }

  const buildEpoch = metadata.buildEpoch instanceof Date
    ? metadata.buildEpoch.toISOString()
    : null;
  if (!buildEpoch) {
    throw new Error(expectedType + " database has no valid build epoch");
  }

  return {
    size: fileStat.size,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    buildEpoch,
  };
}

async function uploadToR2(filePath, objectKey, metadata) {
  const customMetadata = Object.entries(metadata)
    .map(([key, value]) => key.toLowerCase() + "=" + String(value).replaceAll(",", " "))
    .join(",");

  runAws([
    "s3", "cp",
    filePath,
    "s3://" + BUCKET + "/" + objectKey,
    "--endpoint-url", endpoint,
    "--region", "auto",
    "--content-type", "application/octet-stream",
    "--cache-control", "no-cache",
    "--metadata", customMetadata,
    "--no-progress",
  ]);

  console.log("Uploaded " + objectKey + " to R2 (" + metadata.sha256.slice(0, 12) + "…)");
}

async function updateCity(tempDir) {
  const commitResponse = await fetch(
    GITHUB_API + "/repos/" + CITY_REPO + "/commits/master",
    {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "MyIP-MaxMind-R2-Updater",
      },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!commitResponse.ok) {
    throw new Error("Could not resolve " + CITY_REPO + " master commit: HTTP " + commitResponse.status);
  }
  const commit = await commitResponse.json();
  if (!/^[a-f0-9]{40}$/i.test(commit.sha || "")) {
    throw new Error("GitHub returned an invalid City source commit");
  }

  const previous = readR2Metadata(CITY_FILE);
  if (previous?.sourcecommit === commit.sha) {
    console.log("City database is already current at " + commit.sha.slice(0, 12) + "…");
    return { updated: false, commit: commit.sha };
  }

  const archivePath = join(tempDir, CITY_ARCHIVE);
  const databasePath = join(tempDir, CITY_FILE);
  const sourceUrl = "https://raw.githubusercontent.com/" + CITY_REPO + "/" + commit.sha + "/" + CITY_ARCHIVE;

  console.log("Downloading City database from " + CITY_REPO + "@" + commit.sha.slice(0, 12));
  await downloadToFile(sourceUrl, archivePath, {}, "GeoLite2-City");
  await decompressGzip(archivePath, databasePath);

  const validated = await validateDatabase(databasePath, "GeoLite2-City");
  if (previous?.sha256 === validated.sha256) {
    console.log("City database content is unchanged; skipping the R2 write.");
    return {
      updated: false,
      contentUnchanged: true,
      sourceCommit: commit.sha,
      buildEpoch: validated.buildEpoch,
      size: validated.size,
    };
  }

  await uploadToR2(databasePath, CITY_FILE, {
    sourcerepo: CITY_REPO,
    sourcecommit: commit.sha,
    buildepoch: validated.buildEpoch,
    sha256: validated.sha256,
  });

  return {
    updated: true,
    commit: commit.sha,
    buildEpoch: validated.buildEpoch,
    size: validated.size,
  };
}

async function updateCountry(tempDir, licenseKey) {
  const archivePath = join(tempDir, COUNTRY_ARCHIVE);
  const extractedDir = join(tempDir, "country-extracted");
  const databasePath = join(tempDir, COUNTRY_FILE);
  const url = new URL(MAXMIND_DOWNLOAD);
  url.searchParams.set("edition_id", "GeoLite2-Country");
  url.searchParams.set("license_key", licenseKey);
  url.searchParams.set("suffix", "tar.gz");

  const previous = readR2Metadata(COUNTRY_FILE);
  const remoteLastModified = await getMaxMindLastModified(url);
  const previousBuildTime = Date.parse(previous?.buildepoch || "");

  if (remoteLastModified && Number.isFinite(previousBuildTime) &&
      remoteLastModified <= previousBuildTime) {
    console.log("Country database is already current (MaxMind Last-Modified: " +
      new Date(remoteLastModified).toISOString() + ").");
    return {
      updated: false,
      buildEpoch: previous.buildepoch,
      checkedAt: new Date().toISOString(),
    };
  }

  if (!remoteLastModified) {
    console.log("MaxMind did not provide a valid Country Last-Modified header; downloading to verify the database.");
  } else {
    console.log("MaxMind Country database is newer than the R2 copy; downloading the update.");
  }

  await downloadToFile(url, archivePath, {}, "MaxMind GeoLite2-Country");

  await mkdir(extractedDir, { recursive: true });
  const tarResult = spawnSync("tar", ["-xzf", archivePath, "-C", extractedDir], {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  if (tarResult.error) throw tarResult.error;
  if (tarResult.status !== 0) {
    throw new Error("Could not extract the MaxMind Country archive: " + (tarResult.stderr || "").trim());
  }

  const extracted = await findFile(extractedDir, COUNTRY_FILE);
  if (!extracted) throw new Error("GeoLite2-Country.mmdb was not present in the MaxMind archive");
  await copyFile(extracted, databasePath);

  const validated = await validateDatabase(databasePath, "GeoLite2-Country");
  if (previous?.sha256 === validated.sha256) {
    console.log("Country database checksum is unchanged; skipping the R2 write.");
    return { updated: false, buildEpoch: validated.buildEpoch };
  }

  await uploadToR2(databasePath, COUNTRY_FILE, {
    sourcerepo: "MaxMind-GeoLite2-Country",
    buildepoch: validated.buildEpoch,
    sha256: validated.sha256,
  });

  return {
    updated: true,
    buildEpoch: validated.buildEpoch,
    size: validated.size,
  };
}

async function updateAsn(tempDir, licenseKey) {
  const archivePath = join(tempDir, ASN_ARCHIVE);
  const extractedDir = join(tempDir, "asn-extracted");
  const databasePath = join(tempDir, ASN_FILE);
  const url = new URL(MAXMIND_DOWNLOAD);
  url.searchParams.set("edition_id", "GeoLite2-ASN");
  url.searchParams.set("license_key", licenseKey);
  url.searchParams.set("suffix", "tar.gz");

  // HEAD checks whether MaxMind has published a newer database. MaxMind
  // documents that these update-check requests do not count toward the
  // GeoLite daily database-download limit.
  const previous = readR2Metadata(ASN_FILE);
  const remoteLastModified = await getMaxMindLastModified(url);
  const previousBuildTime = Date.parse(previous?.buildepoch || "");

  if (remoteLastModified && Number.isFinite(previousBuildTime) &&
      remoteLastModified <= previousBuildTime) {
    console.log("ASN database is already current (MaxMind Last-Modified: " +
      new Date(remoteLastModified).toISOString() + ").");
    return {
      updated: false,
      buildEpoch: previous.buildepoch,
      checkedAt: new Date().toISOString(),
    };
  }

  if (!remoteLastModified) {
    console.log("MaxMind did not provide a valid Last-Modified header; downloading to verify the ASN database.");
  } else {
    console.log("MaxMind ASN database is newer than the R2 copy; downloading the update.");
  }

  await downloadToFile(url, archivePath, {}, "MaxMind GeoLite2-ASN");

  await mkdir(extractedDir, { recursive: true });
  const tarResult = spawnSync("tar", ["-xzf", archivePath, "-C", extractedDir], {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  if (tarResult.error) throw tarResult.error;
  if (tarResult.status !== 0) {
    throw new Error("Could not extract the MaxMind ASN archive: " + (tarResult.stderr || "").trim());
  }

  const extracted = await findFile(extractedDir, ASN_FILE);
  if (!extracted) throw new Error("GeoLite2-ASN.mmdb was not present in the MaxMind archive");
  await copyFile(extracted, databasePath);

  const validated = await validateDatabase(databasePath, "GeoLite2-ASN");
  if (previous?.sha256 === validated.sha256) {
    console.log("ASN database checksum is unchanged; skipping the R2 write.");
    return { updated: false, buildEpoch: validated.buildEpoch };
  }

  await uploadToR2(databasePath, ASN_FILE, {
    sourcerepo: "MaxMind-GeoLite2-ASN",
    buildepoch: validated.buildEpoch,
    sha256: validated.sha256,
  });

  return {
    updated: true,
    buildEpoch: validated.buildEpoch,
    size: validated.size,
  };
}
async function main() {
  // Require the credential up front so this workflow can never silently
  // succeed while leaving the ASN database stale.
  const licenseKey = required("MAXMIND_LICENSE_KEY");
  const tempDir = await mkdtemp(join(tmpdir(), "myip-maxmind-r2-"));
  try {
    const city = await updateCity(tempDir);
    const country = await updateCountry(tempDir, licenseKey);
    const asn = await updateAsn(tempDir, licenseKey);

    console.log("MaxMind R2 update finished.");
    console.log(JSON.stringify({ city, country, asn }, null, 2));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("MaxMind R2 update failed:", error.message);
  process.exitCode = 1;
});
