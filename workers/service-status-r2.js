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
export const SERVICE_STATUS_REFRESH_LOCK_KEY = "service-status/refresh-lock.json";
export const SERVICE_STATUS_BATCH_SIZE = 5;
export const SERVICE_STATUS_BATCH_COUNT = Math.ceil(STATUS_PROVIDERS.length / SERVICE_STATUS_BATCH_SIZE);
const PROVIDER_CONCURRENCY = 2;
const SNAPSHOT_VERSION = 1;
const REFRESH_LEASE_MS = 90_000;
const REFRESH_COOLDOWN_MS = 60_000;
const REFRESH_FAILURE_COOLDOWN_MS = 15_000;
const DETAIL_LEASE_MS = 30_000;
const DETAIL_COOLDOWN_MS = 60_000;
const DETAIL_FAILURE_COOLDOWN_MS = 10_000;

const readCoordinationState = async (bucket, key) => {
  const object = await bucket.get(key);
  if (!object) return { state: null, etag: null };
  try {
    const state = JSON.parse(await object.text());
    return { state: state && typeof state === "object" ? state : null, etag: object.etag ?? null };
  } catch {
    return { state: null, etag: object.etag ?? null };
  }
};

const writeCoordinationState = (bucket, key, state, etag) => bucket.put(
  key,
  JSON.stringify(state),
  {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
  },
);

const refreshBusyResponse = async (bucket, reason) => ({
  ...(await getServiceStatusOverview(bucket)),
  skipped: true,
  skipReason: reason,
  totalBatches: SERVICE_STATUS_BATCH_COUNT,
});

async function claimRefreshBatch(bucket, runId, batchIndex) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { state, etag } = await readCoordinationState(bucket, SERVICE_STATUS_REFRESH_LOCK_KEY);
    const now = Date.now();

    if (batchIndex === 0) {
      if (state?.owner && Number(state.leaseExpiresAt) > now) {
        return { acquired: false, reason: "refresh_in_progress" };
      }
      if (Number(state?.cooldownUntil) > now) {
        return { acquired: false, reason: "cooldown" };
      }
    } else {
      if (state?.owner !== runId || Number(state.leaseExpiresAt) <= now) {
        return { acquired: false, reason: "refresh_not_owned" };
      }
      if (state.inFlightBatch !== null && state.inFlightBatch !== undefined) {
        return { acquired: false, reason: "batch_in_progress" };
      }
      if (state.nextBatch !== batchIndex) {
        return { acquired: false, reason: "batch_out_of_sequence" };
      }
    }

    const next = batchIndex === 0
      ? {
          version: 1,
          owner: runId,
          leaseExpiresAt: now + REFRESH_LEASE_MS,
          nextBatch: 0,
          inFlightBatch: 0,
          cooldownUntil: 0,
        }
      : {
          ...state,
          leaseExpiresAt: now + REFRESH_LEASE_MS,
          inFlightBatch: batchIndex,
        };

    const written = await writeCoordinationState(bucket, SERVICE_STATUS_REFRESH_LOCK_KEY, next, etag);
    if (written) return { acquired: true };
  }
  return { acquired: false, reason: "lock_contention" };
}

async function completeRefreshBatch(bucket, runId, batchIndex) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { state, etag } = await readCoordinationState(bucket, SERVICE_STATUS_REFRESH_LOCK_KEY);
    if (state?.owner !== runId || state.inFlightBatch !== batchIndex) {
      throw new Error("Service Status refresh lease was lost");
    }

    const lastBatch = batchIndex === SERVICE_STATUS_BATCH_COUNT - 1;
    const now = Date.now();
    const next = lastBatch
      ? {
          version: 1,
          owner: null,
          leaseExpiresAt: 0,
          nextBatch: 0,
          inFlightBatch: null,
          cooldownUntil: now + REFRESH_COOLDOWN_MS,
          lastCompletedAt: new Date(now).toISOString(),
        }
      : {
          ...state,
          leaseExpiresAt: now + REFRESH_LEASE_MS,
          nextBatch: batchIndex + 1,
          inFlightBatch: null,
        };

    const written = await writeCoordinationState(bucket, SERVICE_STATUS_REFRESH_LOCK_KEY, next, etag);
    if (written) return;
  }
  throw new Error("Unable to advance Service Status refresh lease");
}

async function abandonRefreshBatch(bucket, runId, batchIndex) {
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { state, etag } = await readCoordinationState(bucket, SERVICE_STATUS_REFRESH_LOCK_KEY);
      if (state?.owner !== runId || state.inFlightBatch !== batchIndex) return;
      const now = Date.now();
      const next = {
        version: 1,
        owner: null,
        leaseExpiresAt: 0,
        nextBatch: 0,
        inFlightBatch: null,
        cooldownUntil: now + REFRESH_FAILURE_COOLDOWN_MS,
        lastFailedAt: new Date(now).toISOString(),
      };
      if (await writeCoordinationState(bucket, SERVICE_STATUS_REFRESH_LOCK_KEY, next, etag)) return;
    }
  } catch (error) {
    console.warn("MyIP Service Status refresh lock release failed", error);
  }
}

async function claimDetailRefresh(bucket, id, owner) {
  const key = `service-status/detail-locks/${id}.json`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { state, etag } = await readCoordinationState(bucket, key);
    const now = Date.now();
    if (state?.owner && Number(state.leaseExpiresAt) > now) return { acquired: false, key };
    if (Number(state?.cooldownUntil) > now) return { acquired: false, key };
    const next = {
      version: 1,
      owner,
      leaseExpiresAt: now + DETAIL_LEASE_MS,
      cooldownUntil: 0,
    };
    const written = await writeCoordinationState(bucket, key, next, etag);
    if (written) return { acquired: true, key };
  }
  return { acquired: false, key };
}

async function releaseDetailRefresh(bucket, key, owner, failed = false) {
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { state, etag } = await readCoordinationState(bucket, key);
      if (state?.owner !== owner) return;
      const now = Date.now();
      const next = {
        version: 1,
        owner: null,
        leaseExpiresAt: 0,
        cooldownUntil: now + (failed ? DETAIL_FAILURE_COOLDOWN_MS : DETAIL_COOLDOWN_MS),
        refreshedAt: failed ? null : new Date(now).toISOString(),
      };
      if (await writeCoordinationState(bucket, key, next, etag)) return;
    }
  } catch (error) {
    console.warn("MyIP Service Status detail lock release failed", error);
  }
}

async function persistProviderDetail(bucket, provider) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await readSnapshotState(bucket);
    const providersById = new Map(current.snapshot.providers.map((item) => [item.id, item]));
    providersById.set(provider.id, provider);
    const updatedAt = new Date().toISOString();
    const nextSnapshot = {
      ...current.snapshot,
      updatedAt,
      providers: STATUS_PROVIDERS.map((item) =>
        providersById.get(item.id) ?? unknownProvider(item),
      ),
    };
    const written = await bucket.put(
      SERVICE_STATUS_OBJECT_KEY,
      JSON.stringify(nextSnapshot),
      {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: {
          updatedAt,
          providerCount: String(nextSnapshot.providers.length),
        },
        onlyIf: current.etag
          ? { etagMatches: current.etag }
          : { etagDoesNotMatch: "*" },
      },
    );
    if (written) return provider;
  }
  throw new Error("Unable to persist Service Status provider detail");
}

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, { timeoutMs = 8000, retries = 0 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchUpstream(url, {
        timeoutMs,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`upstream ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(250);
    }
  }
  throw lastError ?? new Error("upstream request failed");
}

async function refreshProvider(provider, previous) {
  const structureUrl = provider.platform === "incident.io"
    ? `${provider.api}/proxy/${new URL(provider.api).host}`
    : null;

  // Replit's public Statuspage API can respond more slowly from edge Workers.
  // Give it one bounded retry while keeping the client refresh under 30 s.
  const requestOptions = provider.id === "replit"
    ? { timeoutMs: 10000, retries: 1 }
    : undefined;
  const urls = [
    `${provider.api}/api/v2/summary.json`,
    `${provider.api}/api/v2/incidents.json`,
  ];
  if (structureUrl) urls.push(structureUrl);

  const settled = await Promise.allSettled(urls.map((url) => fetchJson(url, requestOptions)));
  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      const reason = result.reason;
      console.warn("MyIP Service Status upstream request failed", {
        provider: provider.id,
        endpoint: new URL(urls[index]).pathname,
        error: reason?.name || "Error",
        message: String(reason?.message ?? reason).slice(0, 180),
      });
    }
  });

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

  // The overview sweep already fetches components and incidents, so detail
  // expansion can reuse this provider-level freshness marker without another
  // upstream round trip.
  entry.checkedAt = new Date().toISOString();
  return entry;
}


export async function refreshServiceStatusProviderDetail(bucket, id, { siteUrl } = {}) {
  if (!bucket || typeof bucket.get !== "function" || typeof bucket.put !== "function") {
    throw new Error("MYIP_DATASETS R2 binding is unavailable");
  }

  const provider = STATUS_PROVIDERS.find((item) => item.id === id);
  if (!provider) return null;

  const baseUrl = String(siteUrl || "https://ip.qfj-homelab.net").replace(/\/+$/, "");
  setUpstreamUserAgent(`MyIP/8.4.0/${baseUrl}`);

  const snapshot = await readServiceStatusSnapshot(bucket);
  const previous = snapshot.providers.find((item) => item.id === id) ?? unknownProvider(provider);
  const checkedAt = Date.parse(previous.checkedAt || "");
  if (Number.isFinite(checkedAt) && Date.now() - checkedAt < DETAIL_COOLDOWN_MS) {
    return previous;
  }

  const owner = `detail-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const lock = await claimDetailRefresh(bucket, id, owner);

  // Other visitors share the last-known-good detail instead of querying the
  // same provider again during an active refresh or the cooldown window.
  if (!lock.acquired) return previous;

  let failed = false;
  try {
    const updated = await refreshProvider(provider, previous);
    await persistProviderDetail(bucket, updated);
    return updated;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await releaseDetailRefresh(bucket, lock.key, owner, failed);
  }
}

export async function refreshServiceStatusBatch(bucket, { siteUrl, batchIndex, runId } = {}) {
  if (!bucket || typeof bucket.get !== "function" || typeof bucket.put !== "function") {
    throw new Error("MYIP_DATASETS R2 binding is unavailable");
  }
  if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(runId)) {
    throw new Error("Invalid Service Status refresh run ID");
  }

  const batchCount = SERVICE_STATUS_BATCH_COUNT;
  const selectedBatch = batchIndex;
  if (!Number.isInteger(selectedBatch) || selectedBatch < 0 || selectedBatch >= batchCount) {
    throw new Error("Invalid Service Status batch index");
  }

  const claim = await claimRefreshBatch(bucket, runId, selectedBatch);
  if (!claim.acquired) return refreshBusyResponse(bucket, claim.reason);

  try {
    const baseUrl = String(siteUrl || "https://ip.qfj-homelab.net").replace(/\/+$/, "");
    setUpstreamUserAgent(`MyIP/8.4.0/${baseUrl}`);

    const snapshotState = await readSnapshotState(bucket);
    const snapshot = snapshotState.snapshot;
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

    await completeRefreshBatch(bucket, runId, selectedBatch);
    return {
      updatedAt,
      refreshed: selected.map((provider) => provider.id),
      providers: nextSnapshot.providers.map(overviewEntry),
      nextBatch,
      totalBatches: batchCount,
    };
  } catch (error) {
    await abandonRefreshBatch(bucket, runId, selectedBatch);
    throw error;
  }
}
