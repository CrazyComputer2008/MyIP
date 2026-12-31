/**
 * Deploy MyIP from Cloudflare Workers Builds.
 *
 * Workers Builds variables/secrets exist only inside the CI container. They
 * do not automatically become Worker runtime bindings. This script copies
 * the selected CI values into a temporary Wrangler config/secrets file and
 * uploads them in the same production deployment.
 *
 * No credential values are written to the repository or printed to logs.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const WORKER_NAME = "myip";
const WRANGLER_VERSION = "4.177.0";
const BASE_CONFIG = "wrangler.jsonc";

const REQUIRED_RUNTIME_SECRETS = [
  "IPINFO_API_KEY",
  "IPAPIIS_API_KEY",
  "IP2LOCATION_API_KEY",
  "CLOUDFLARE_API_KEY"
];

const OPTIONAL_RUNTIME_SECRETS = [
  "IPINFO_API_TOKEN",
  "IPLOCATE_IO_API_KEY",
  "BIGDATACLOUD_API_KEY",
  "GOOGLE_MAP_API_KEY",
  "CLOUDFLARE_API",
  "IPCHECKING_API_KEY"
];

const REQUIRED_RUNTIME_VARS = [
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_KV_NAMESPACE_ID"
];

const OPTIONAL_RUNTIME_VARS = [
  "IPCHECKING_API_ENDPOINT"
];

function readBuildValue(name) {
  const value = process.env[name];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function requiredValues(names) {
  const missing = names.filter((name) => readBuildValue(name) === undefined);
  if (missing.length) {
    throw new Error(
      "Missing required Workers Builds variables/secrets: " + missing.join(", ")
    );
  }
  return Object.fromEntries(names.map((name) => [name, readBuildValue(name)]));
}

function optionalValues(names) {
  return Object.fromEntries(
    names
      .map((name) => [name, readBuildValue(name)])
      .filter(([, value]) => value !== undefined)
  );
}

function runWrangler(configPath, secretsPath) {
  const executable = process.platform === "win32" ? "npx.cmd" : "npx";
  const args = [
    "--yes",
    "wrangler@" + WRANGLER_VERSION,
    "deploy",
    "--config",
    configPath,
    "--secrets-file",
    secretsPath
  ];

  const result = spawnSync(executable, args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    shell: process.platform === "win32"
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error("Wrangler deploy failed with exit code " + (result.status ?? "unknown"));
  }
}

function main() {
  const secrets = {
    ...requiredValues(REQUIRED_RUNTIME_SECRETS),
    ...optionalValues(OPTIONAL_RUNTIME_SECRETS)
  };
  const runtimeVars = {
    ...requiredValues(REQUIRED_RUNTIME_VARS),
    ...optionalValues(OPTIONAL_RUNTIME_VARS)
  };

  const baseConfig = JSON.parse(readFileSync(BASE_CONFIG, "utf8"));
  if (baseConfig.name !== WORKER_NAME) {
    throw new Error(
      "Expected Wrangler Worker name " + WORKER_NAME + " but found " + String(baseConfig.name)
    );
  }

  baseConfig.keep_vars = true;
  baseConfig.vars = { ...(baseConfig.vars || {}), ...runtimeVars };

  const configPath = join(
    process.cwd(),
    ".wrangler.deploy." + randomUUID() + ".json"
  );
  const secretDirectory = mkdtempSync(join(tmpdir(), "myip-worker-secrets-"));
  const secretsPath = join(secretDirectory, "secrets.json");

  try {
    writeFileSync(configPath, JSON.stringify(baseConfig, null, 2), { mode: 0o600 });
    writeFileSync(secretsPath, JSON.stringify(secrets), { mode: 0o600 });

    console.log(
      "Deploying " + WORKER_NAME + " with "
      + Object.keys(secrets).length + " runtime secret(s) and "
      + Object.keys(runtimeVars).length + " runtime variable(s)."
    );

    runWrangler(configPath, secretsPath);
  } finally {
    rmSync(configPath, { force: true });
    rmSync(secretDirectory, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error("MyIP Worker deploy failed:", error.message);
  process.exitCode = 1;
}
