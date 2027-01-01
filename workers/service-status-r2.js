// R2-backed snapshots and bounded live refreshes for the Service Status tool.
//
// A live refresh is split into small HTTP invocations. Each invocation
// refreshes at most five providers (up to 15 upstream subrequests), with at
// most two providers in flight (six outgoing connections). The frontend
// walks every batch sequentially when the page opens or the user refreshes.
// R2 keeps a shared last-known-good snapshot across Worker isolates.

import { fetchUpstream, setUpstreamUserAgent } from "../common/fetch-with-timeout.js";
import { STATUS_PROVIDERS } from "../server/service-status-providers.js";
import { assembleProvider, overviewEntry } from "../server/service-status-transform.js";

export const SERVICE_STATUS_OBJECT_KEY = "service-status/snapshot.json";
export const SERVICE_STATUS_BATCH_SIZE = 5;
export const SERVICE_STATUS_BATCH_COUNT = Math.ceil(STATUS_PROVIDERS.length / SERVICE_STATUS_BATCH_SIZE);
const PROVIDER_CONCURRENCY = 2;
const SNAPSHOT_VERSION = 1;

const unknownProvider = (provider) => assembleProvider(provider, null, null);

const emptySnapshot = () => ({
  version: SNAPSHOT_VERSION,
  updatedAt: null,
  nextBatch: 0,
  providers: STATUS_PROVIDERS.map(unknownProvider),
});

const normalizeSnapshot = (value) => {
  if (!value || value.version !== SNAPSHOT_VERSION || !Array.isArray(value.providers)) {
    return emptySnapshot();
  }

  const savedById = new Map(
    value.providers
      .filter((provider) => provider && typeof provider.id === "string")
      .map((provider) => [provider.id, provider]),
  );
  const nextBatch = Number.isInteger(value.nextBatch) && value.nextBatch >= 0
    ? value.nextBatch % SERVICE_STATUS_BATCH_COUNT
    : 0;

  return {
    version: SNAPSHOT_VERSION,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
    nextBatch,
    providers: STATUS_PROVIDERS.map((provider) => savedById.get(provider.id) ?? unknownProvider(provider)),
  };
};

async function readSnapshotState(bucket) {
  if (!bucket || typeof bucket.get !== "function") {
    throw new Error("MYIP_DATASETS R2 binding is unavailable");
  }

  const object = await bucket.get(SERVICE_STATUS_OBJECT_KEY);
  if (!object) return { snapshot: emptySnapshot(), etag: null };

  try {
    return {
      snapshot: normalizeSnapshot(JSON.parse(await object.text())),
      etag: object.etag ?? null,
    };
  } catch {
    return { snapshot: emptySnapshot(), etag: object.etag ?? null };
  }
}

export async function readServiceStatusSnapshot(bucket) {
  return (await readSnapshotState(bucket)).snapshot;
}

export async function getServiceStatusOverview(bucket) {
  const snapshot = await readServiceStatusSnapshot(bucket);
  return {
    updatedAt: snapshot.updatedAt,
    providers: snapshot.providers.map(overviewEntry),
  };
}

export async function getServiceStatusDetail(bucket, id) {
  const snapshot = await readServiceStatusSnapshot(bucket);
  return snapshot.providers.find((provider) => provider.id === id) ?? null;
}

async function fetchJson(url) {
  const response = await fetchUpstream(url);
  if (!response.ok) throw new Error(`upstream ${response.status}`);
  return response.json();
}

async function refreshProvider(provider, previous) {
  const structureUrl = provider.platform === "incident.io"
    ? `${provider.api}/proxy/${new URL(provider.api).host}`
    : null;

  const requests = [
    fetchJson(`${provider.api}/api/v2/summary.json`),
    fetchJson(`${provider.api}/api/v2/incidents.json`),
  ];
  if (structureUrl) requests.push(fetchJson(structureUrl));

  const settled = await Promise.allSettled(requests);
  const summaryJson = settled[0].status === "fulfilled" ? settled[0].value : null;
  const incidentsJson = settled[1].status === "fulfilled" ? settled[1].value : null;
  const structureJson = structureUrl && settled[2].status === "fulfilled" ? settled[2].value : null;

  // A transient summary failure must not erase a previously good status.
  if (!summaryJson) {
    if (previous && previous.indicator !== "unknown") return previous;
    return unknownProvider(provider);
  }

  const entry = assembleProvider(provider, summaryJson, incidentsJson, structureJson);

  // Preserve the last useful incident list when only that endpoint blips.
  if (!incidentsJson && previous?.incidents?.length) {
    entry.incidents = previous.incidents;
    entry.latestIssueAt = previous.latestIssueAt ?? null;
  }

  return entry;
}


export async function refreshServiceStatusProviderDetail(bucket, id, { siteUrl } = {}) {
  if (!bucket || typeof bucket.get !== "function") {
    throw new Error("MYIP_DATASETS R2 binding is unavailable");
  }

  const provider = STATUS_PROVIDERS.find((item) => item.id === id);
  if (!provider) return null;

  const baseUrl = String(siteUrl || "https://ip.qfj-homelab.net").replace(/\/+$/, "");
  setUpstreamUserAgent(`MyIP/8.4.0/${baseUrl}`);

  const snapshot = await readServiceStatusSnapshot(bucket);
  const previous = snapshot.providers.find((item) => item.id === id);
  return refreshProvider(provider, previous);
}

export async function refreshServiceStatusBatch(bucket, { siteUrl, batchIndex } = {}) {
  if (!bucket || typeof bucket.get !== "function" || typeof bucket.put !== "function") {
    throw new Error("MYIP_DATASETS R2 binding is unavailable");
  }

  const baseUrl = String(siteUrl || "https://ip.qfj-homelab.net").replace(/\/+$/, "");
  setUpstreamUserAgent(`MyIP/8.4.0/${baseUrl}`);

  const snapshotState = await readSnapshotState(bucket);
  const snapshot = snapshotState.snapshot;
  const batchCount = SERVICE_STATUS_BATCH_COUNT;
  const selectedBatch = batchIndex === undefined ? snapshot.nextBatch : batchIndex;
  if (!Number.isInteger(selectedBatch) || selectedBatch < 0 || selectedBatch >= batchCount) {
    throw new Error("Invalid Service Status batch index");
  }
  const start = selectedBatch * SERVICE_STATUS_BATCH_SIZE;
  const selected = STATUS_PROVIDERS.slice(start, start + SERVICE_STATUS_BATCH_SIZE);
  const providersById = new Map(snapshot.providers.map((provider) => [provider.id, provider]));

  // Two providers at once × at most three requests each = six concurrent
  // outbound connections, matching the Workers Free per-invocation limit.
  for (let index = 0; index < selected.length; index += PROVIDER_CONCURRENCY) {
    const group = selected.slice(index, index + PROVIDER_CONCURRENCY);
    const updated = await Promise.all(group.map((provider) =>
      refreshProvider(provider, providersById.get(provider.id)),
    ));
    for (const provider of updated) providersById.set(provider.id, provider);
  }

  const updatedProviders = selected.map((provider) => providersById.get(provider.id));
  const nextBatch = (selectedBatch + 1) % batchCount;
  let expectedEtag = snapshotState.etag;
  let nextSnapshot = null;
  let updatedAt = null;
  let written = false;

  // R2 conditional writes prevent two visitors refreshing different batches
  // from overwriting each other's provider updates. On a conflict, re-read
  // the latest snapshot, merge this batch, and retry with its current ETag.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    updatedAt = new Date().toISOString();
    const baseSnapshot = attempt === 0 ? snapshot : (await readSnapshotState(bucket)).snapshot;
    if (attempt > 0) {
      const latestState = await readSnapshotState(bucket);
      expectedEtag = latestState.etag;
      const mergedById = new Map(latestState.snapshot.providers.map((provider) => [provider.id, provider]));
      for (const provider of updatedProviders) mergedById.set(provider.id, provider);
      nextSnapshot = {
        version: SNAPSHOT_VERSION,
        updatedAt,
        nextBatch,
        providers: STATUS_PROVIDERS.map((provider) =>
          mergedById.get(provider.id) ?? unknownProvider(provider),
        ),
      };
    } else {
      nextSnapshot = {
        version: SNAPSHOT_VERSION,
        updatedAt,
        nextBatch,
        providers: STATUS_PROVIDERS.map((provider) =>
          providersById.get(provider.id) ?? unknownProvider(provider),
        ),
      };
    }

    const options = {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: {
        updatedAt,
        nextBatch: String(nextBatch),
        providerCount: String(nextSnapshot.providers.length),
      },
      onlyIf: expectedEtag
        ? { etagMatches: expectedEtag }
        : { etagDoesNotMatch: "*" },
    };
    const result = await bucket.put(SERVICE_STATUS_OBJECT_KEY, JSON.stringify(nextSnapshot), options);
    if (result) {
      written = true;
      break;
    }
  }

  if (!written || !nextSnapshot) {
    throw new Error("Service Status snapshot changed repeatedly during refresh");
  }

  return {
    updatedAt,
    refreshed: selected.map((provider) => provider.id),
    providers: nextSnapshot.providers.map(overviewEntry),
    nextBatch,
    totalBatches: batchCount,
  };
}
