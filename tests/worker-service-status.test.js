import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  SERVICE_STATUS_BATCH_COUNT,
  SERVICE_STATUS_BATCH_SIZE,
  SERVICE_STATUS_OBJECT_KEY,
  getServiceStatusDetail,
  getServiceStatusOverview,
  readServiceStatusSnapshot,
  refreshServiceStatusBatch,
  refreshServiceStatusProviderDetail,
} from "../workers/service-status-r2.js";
import { STATUS_PROVIDERS } from "../server/service-status-providers.js";
import { setUpstreamUserAgent } from "../common/fetch-with-timeout.js";

class MemoryBucket {
  value = null;
  etag = null;
  version = 0;

  async get(key) {
    assert.equal(key, SERVICE_STATUS_OBJECT_KEY);
    return this.value === null
      ? null
      : { text: async () => this.value, etag: this.etag };
  }

  async put(key, value, options) {
    assert.equal(key, SERVICE_STATUS_OBJECT_KEY);
    assert.equal(options.httpMetadata.contentType, "application/json; charset=utf-8");

    const condition = options.onlyIf;
    if (condition?.etagMatches && (!this.value || this.etag !== condition.etagMatches)) {
      return null;
    }
    if (condition?.etagDoesNotMatch === "*" && this.value !== null) {
      return null;
    }

    this.value = String(value);
    this.etag = `etag-${++this.version}`;
    return { etag: this.etag };
  }
}

const upstreamResponse = (url) => {
  const host = new URL(url).host;
  const provider = STATUS_PROVIDERS.find((item) => new URL(item.api).host === host);
  const names = provider?.components?.include ?? ["API"];
  return new Response(JSON.stringify({
    status: { indicator: "none" },
    components: names.map((name) => ({ id: name, name, status: "operational" })),
    incidents: [],
    summary: { structure: { items: [] }, affected_components: [] },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setUpstreamUserAgent(null);
});

describe("Worker Service Status R2 snapshot", () => {
  it("returns a complete, unknown snapshot before the first live refresh", async () => {
    const bucket = new MemoryBucket();
    const snapshot = await readServiceStatusSnapshot(bucket);
    const overview = await getServiceStatusOverview(bucket);

    assert.equal(snapshot.updatedAt, null);
    assert.equal(snapshot.providers.length, STATUS_PROVIDERS.length);
    assert.ok(snapshot.providers.every((provider) => provider.indicator === "unknown"));
    assert.equal(overview.providers.length, STATUS_PROVIDERS.length);
    assert.equal(overview.providers[0].id, STATUS_PROVIDERS[0].id);
  });

  it("refreshes bounded batches, rotates through every provider, and persists the complete snapshot", async () => {
    const bucket = new MemoryBucket();
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      return upstreamResponse(url);
    };

    const batchCount = Math.ceil(STATUS_PROVIDERS.length / SERVICE_STATUS_BATCH_SIZE);
    const visited = [];
    let result;
    for (let i = 0; i < batchCount; i += 1) {
      result = await refreshServiceStatusBatch(bucket, { siteUrl: "https://ip.qfj-homelab.net/" });
      visited.push(...result.refreshed);
    }

    assert.equal(new Set(visited).size, STATUS_PROVIDERS.length);
    assert.equal(visited.length, STATUS_PROVIDERS.length);
    assert.ok(requested.length <= batchCount * SERVICE_STATUS_BATCH_SIZE * 3);
    assert.ok(requested.length / batchCount <= 15);
    assert.ok(result.updatedAt);
    assert.equal(result.nextBatch, 0);

    const snapshot = await readServiceStatusSnapshot(bucket);
    assert.equal(snapshot.updatedAt, result.updatedAt);
    assert.equal(snapshot.providers.length, STATUS_PROVIDERS.length);
    assert.ok(snapshot.providers.every((provider) => provider.indicator === "none"));
    const detail = await getServiceStatusDetail(bucket, STATUS_PROVIDERS[0].id);
    assert.equal(detail.components[0].name, "API");
  });

  it("refreshes a specifically requested batch and returns the updated overview", async () => {
    const bucket = new MemoryBucket();
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      return upstreamResponse(url);
    };

    const first = await refreshServiceStatusBatch(bucket, { batchIndex: 0 });
    const last = await refreshServiceStatusBatch(bucket, { batchIndex: SERVICE_STATUS_BATCH_COUNT - 1 });

    assert.equal(first.totalBatches, SERVICE_STATUS_BATCH_COUNT);
    assert.equal(first.refreshed.length, SERVICE_STATUS_BATCH_SIZE);
    assert.equal(last.refreshed.length, STATUS_PROVIDERS.length % SERVICE_STATUS_BATCH_SIZE || SERVICE_STATUS_BATCH_SIZE);
    assert.equal(first.providers.length, STATUS_PROVIDERS.length);
    assert.equal(last.providers.length, STATUS_PROVIDERS.length);
    const requestedProviders = [
      ...STATUS_PROVIDERS.slice(0, SERVICE_STATUS_BATCH_SIZE),
      ...STATUS_PROVIDERS.slice((SERVICE_STATUS_BATCH_COUNT - 1) * SERVICE_STATUS_BATCH_SIZE),
    ];
    const expectedRequests = requestedProviders.reduce(
      (count, provider) => count + (provider.platform === "incident.io" ? 3 : 2),
      0,
    );
    assert.equal(requested.length, expectedRequests);
  });

  it("merges concurrent batch writes instead of dropping another batch's results", async () => {
    const bucket = new MemoryBucket();
    globalThis.fetch = async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return upstreamResponse(url);
    };

    await Promise.all([
      refreshServiceStatusBatch(bucket, { batchIndex: 0 }),
      refreshServiceStatusBatch(bucket, { batchIndex: 1 }),
    ]);

    const snapshot = await readServiceStatusSnapshot(bucket);
    const refreshedIds = new Set([
      ...STATUS_PROVIDERS.slice(0, SERVICE_STATUS_BATCH_SIZE).map((provider) => provider.id),
      ...STATUS_PROVIDERS.slice(SERVICE_STATUS_BATCH_SIZE, SERVICE_STATUS_BATCH_SIZE * 2).map((provider) => provider.id),
    ]);
    for (const provider of snapshot.providers) {
      assert.equal(provider.indicator, refreshedIds.has(provider.id) ? "none" : "unknown");
    }
  });

  it("fetches a provider's components and incidents live when its detail is opened", async () => {
    const bucket = new MemoryBucket();
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      return upstreamResponse(url);
    };

    const provider = STATUS_PROVIDERS.find((item) => item.id === "chatgpt");
    const detail = await refreshServiceStatusProviderDetail(bucket, "chatgpt");

    assert.equal(detail.id, "chatgpt");
    assert.ok(detail.components.length > 0);
    assert.equal(requested.length, 3);
    assert.ok(requested.some((url) => url.endsWith("/api/v2/summary.json")));
    assert.ok(requested.some((url) => url.endsWith("/api/v2/incidents.json")));
    assert.ok(requested.some((url) => url === `${provider.api}/proxy/${new URL(provider.api).host}`));
  });

  it("retries a transient Replit Statuspage API failure once", async () => {
    const bucket = new MemoryBucket();
    const calls = new Map();
    globalThis.fetch = async (url) => {
      const key = String(url);
      calls.set(key, (calls.get(key) || 0) + 1);
      if (key === "https://status.replit.com/api/v2/summary.json" && calls.get(key) === 1) {
        return new Response("temporarily unavailable", { status: 503 });
      }
      return upstreamResponse(url);
    };

    const detail = await refreshServiceStatusProviderDetail(bucket, "replit");

    assert.equal(detail.id, "replit");
    assert.equal(detail.indicator, "none");
    assert.ok(detail.components.length > 0);
    assert.equal(calls.get("https://status.replit.com/api/v2/summary.json"), 2);
    assert.equal(calls.get("https://status.replit.com/api/v2/incidents.json"), 1);
  });

  it("keeps a last-known-good provider status when its next summary request fails", async () => {
    const bucket = new MemoryBucket();
    globalThis.fetch = async (url) => upstreamResponse(url);

    const batchCount = Math.ceil(STATUS_PROVIDERS.length / SERVICE_STATUS_BATCH_SIZE);
    for (let i = 0; i < batchCount; i += 1) {
      await refreshServiceStatusBatch(bucket);
    }

    const firstProvider = STATUS_PROVIDERS[0];
    globalThis.fetch = async (url) => {
      if (String(url) === `${firstProvider.api}/api/v2/summary.json`) {
        return new Response("upstream unavailable", { status: 503 });
      }
      return upstreamResponse(url);
    };

    await refreshServiceStatusBatch(bucket);
    const detail = await getServiceStatusDetail(bucket, firstProvider.id);
    assert.equal(detail.indicator, "none");
    assert.equal(detail.components[0].name, "API");
  });

  it("does not issue upstream requests while serving a snapshot read", async () => {
    const bucket = new MemoryBucket();
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return upstreamResponse("https://status.claude.com/api/v2/summary.json");
    };

    await getServiceStatusOverview(bucket);
    await getServiceStatusDetail(bucket, STATUS_PROVIDERS[0].id);
    assert.equal(calls, 0);
  });
});
