/**
 * Scheduled updater for the five IEEE MAC assignment registries in Cloudflare R2.
 *
 * This script is run by GitHub Actions, never by the Worker request path.
 * All five CSV snapshots are downloaded and validated before any R2 object is
 * modified. Existing root object keys are overwritten only when SHA-256 changes.
 *
 * Required environment:
 *   CLOUDFLARE_ACCOUNT_ID
 *   AWS_ACCESS_KEY_ID
 *   AWS_SECRET_ACCESS_KEY
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { OUI_REGISTRIES, parseRegistry, readOuiRegistries } from "../workers/mac-checker.js";

const BUCKET = "myip-datasets";
const STATUS_OBJECT = "oui-registry-status.json";
const MAX_CSV_BYTES = 25 * 1024 * 1024;
const accountId = required("CLOUDFLARE_ACCOUNT_ID");
const accessKeyId = required("AWS_ACCESS_KEY_ID");
const secretAccessKey = required("AWS_SECRET_ACCESS_KEY");
const endpoint = "https://" + accountId + ".r2.cloudflarestorage.com";
const awsEnv = {
  ...process.env,
  AWS_ACCESS_KEY_ID: accessKeyId,
  AWS_SECRET_ACCESS_KEY: secretAccessKey,
  AWS_DEFAULT_REGION: "auto",
};

function required(name) {
  const value = process.env[name];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Required GitHub Actions variable/secret is missing: " + name);
  }
  return value.trim();
}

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

async function downloadRegistry(spec) {
  const response = await fetch(spec.url, {
    headers: {
      Accept: "text/csv",
      "User-Agent": "MyIP-IEEE-OUI-Updater",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok || !response.body) {
    throw new Error("IEEE " + spec.registry + " download failed with HTTP " + response.status);
  }

  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > MAX_CSV_BYTES) {
    throw new Error("IEEE " + spec.registry + " CSV exceeds the size safety limit");
  }

  const text = await response.text();
  const size = Buffer.byteLength(text, "utf8");
  if (size > MAX_CSV_BYTES) {
    throw new Error("IEEE " + spec.registry + " CSV exceeds the size safety limit");
  }

  // parseRegistry checks the expected header, final newline, assignment width,
  // registry identifier and minimum number of valid assignments.
  const parsed = parseRegistry(text, spec);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");

  return {
    spec,
    text,
    sha256,
    size,
    entries: parsed.length,
    sourceLastModified: response.headers.get("last-modified") || null,
    sourceEtag: response.headers.get("etag") || null,
  };
}

async function uploadText(filePath, objectKey, metadata, contentType) {
  const customMetadata = Object.entries(metadata)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => key.toLowerCase() + "=" + String(value).replaceAll(",", " "))
    .join(",");

  runAws([
    "s3", "cp",
    filePath,
    "s3://" + BUCKET + "/" + objectKey,
    "--endpoint-url", endpoint,
    "--region", "auto",
    "--content-type", contentType,
    "--cache-control", "no-cache",
    "--metadata", customMetadata,
    "--no-progress",
  ]);
}

async function main() {
  const startedAt = new Date();
  const tempDir = await mkdtemp(join(tmpdir(), "myip-ieee-oui-"));
  try {
    console.log("Downloading and validating all five IEEE MAC registries.");

    // Validate every input before the first write, so a malformed or partial
    // upstream CSV cannot replace any of the currently served R2 snapshots.
    const entries = await Promise.all(OUI_REGISTRIES.map(downloadRegistry));
    const texts = Object.fromEntries(entries.map((entry) => [entry.spec.file, entry.text]));
    const blocks = readOuiRegistries(texts);

    const updated = [];
    const unchanged = [];

    for (const entry of entries) {
      const previous = readR2Metadata(entry.spec.file);
      if (previous?.sha256 === entry.sha256) {
        unchanged.push(entry.spec.registry);
        console.log(
          entry.spec.registry + ": unchanged (" + entry.entries.toLocaleString() +
          " assignments, " + entry.size + " bytes)"
        );
        continue;
      }

      const filePath = join(tempDir, entry.spec.file);
      await writeFile(filePath, entry.text, { encoding: "utf8", flag: "wx" });
      await uploadText(filePath, entry.spec.file, {
        source: "standards-oui.ieee.org",
        registry: entry.spec.registry,
        sha256: entry.sha256,
        sourcelastmodified: entry.sourceLastModified,
        sourceetag: entry.sourceEtag,
      }, "text/csv; charset=utf-8");

      updated.push(entry.spec.registry);
      console.log(
        entry.spec.registry + ": uploaded (" + entry.entries.toLocaleString() +
        " assignments, " + entry.size + " bytes)"
      );
    }

    const checkedAt = new Date().toISOString();
    const status = {
      source: "IEEE Registration Authority",
      sourceUrl: "https://standards-oui.ieee.org/",
      checkedAt,
      registries: entries.map((entry) => ({
        registry: entry.spec.registry,
        file: entry.spec.file,
        entries: entry.entries,
        size: entry.size,
        sha256: entry.sha256,
        sourceLastModified: entry.sourceLastModified,
      })),
      updated,
      unchanged,
      totalAssignments: blocks.size,
    };

    // One tiny status-object write per scheduled run lets the Worker health
    // endpoint show when the last successful upstream validation occurred.
    const statusPath = join(tempDir, STATUS_OBJECT);
    await writeFile(statusPath, JSON.stringify(status, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
    });
    await uploadText(statusPath, STATUS_OBJECT, {
      source: "standards-oui.ieee.org",
      lastchecked: checkedAt,
      updatedregistries: updated.join(","),
      registrycount: String(entries.length),
      totalassignments: String(blocks.size),
    }, "application/json; charset=utf-8");

    console.log("IEEE MAC registry update finished.");
    console.log(JSON.stringify({
      checkedAt,
      updated,
      unchanged,
      files: entries.length,
      totalAssignments: blocks.size,
    }, null, 2));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("IEEE MAC registry update failed:", error.message);
  process.exitCode = 1;
});
