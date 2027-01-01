import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  SERVICE_STATUS_BATCH_COUNT,
  SERVICE_STATUS_BATCH_SIZE,
  SERVICE_STATUS_OBJECT_KEY,
  SERVICE_STATUS_REFRESH_LOCK_KEY,
  getServiceStatusDetail,
  getServiceStatusOverview,
  readServiceStatusSnapshot,
  refreshServiceStatusBatch,
  refreshServiceStatusProviderDetail,
} from "../workers/service-status-r2.js";
import { STATUS_PROVIDERS } from "../server/service-status-providers.js";
import { setUpstreamUserAgent } from "../common/fetch-with-timeout.js";

class MemoryBucket {
  objects = new Map();
  version = 0;

  async get(key) {
    const object = this.objects.get(key);
    return object
      ? { text: async () => object.value, etag: object.etag }
      : null;
  }

  async put(key, value, options = {}) {
    if (key === SERVICE_STATUS_OBJECT_KEY || key === SERVICE_STATUS_REFRESH_LOCK_KEY
      || key.startsWith("service-status/detail-locks/")) {
      assert.equal(options.httpMetadata.contentType, "application/json; charset=utf-8");
    }

    const current = this.objects.get(key);
    const condition = options.onlyIf;
    if (condition?.etagMatches && (!current || current.etag !== condition.etagMatches)) {
      return null;
    }
    if (condition?.etagDoesNotMatch === "*" && current) {
      return null;
    }

    const etag = `etag-${++this.version}`;
    this.objects.set(key, { value: String(value), etag });
    return { etag };
  }
}

const expireRefreshCooldown = async (bucket) => {
  const current = await bucket.get(SERVICE_STATUS_REFRESH_LOCK_KEY);
  const state = JSON.parse(await current.text());
  state.owner = null;
  state.leaseExpiresAt = 0;
  state.inFlightBatch = null;
  state.nextBatch = 0;
  state.cooldownUntil = 0;
  await bucket.put(SERVICE_STATUS_REFRESH_LOCK_KEY, JSON.stringify(state), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    onlyIf: { etagMatches: current.etag },
  });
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
      result = await refreshServiceStatusBatch(bucket, {
        siteUrl: "https://ip.qfj-homelab.net/",
        batchIndex: i,
        runId: "full-sweep-test-0001",
      });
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
    assert.ok(detail.checkedAt);

    const callsBeforeDetailReuse = requested.length;
    const reusedDetail = await refreshServiceStatusProviderDetail(bucket, STATUS_PROVIDERS[0].id);
    assert.equal(reusedDetail.components[0].name, "API");
    assert.equal(requested.length, callsBeforeDetailReuse, "recent overview details should not be fetched twice");

    const callsBeforeCooldownCheck = requested.length;
    const cooldown = await refreshServiceStatusBatch(bucket, {
      batchIndex: 0, runId: "cooldown-sweep-0001",
    });
    assert.equal(cooldown.skipped, true);
    assert.equal(cooldown.skipReason, "cooldown");
    assert.equal(requested.length, callsBeforeCooldownCheck);
  });

  it("requires refresh batches to run in order under the same run ID", async () => {
    const bucket = new MemoryBucket();
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      return upstreamResponse(url);
    };

    const first = await refreshServiceStatusBatch(bucket, {
      batchIndex: 0, runId: "ordered-sweep-0001",
    });
    const outOfOrder = await refreshServiceStatusBatch(bucket, {
      batchIndex: 2, runId: "ordered-sweep-0001",
    });
    assert.equal(first.refreshed.length, SERVICE_STATUS_BATCH_SIZE);
    assert.equal(first.totalBatches, SERVICE_STATUS_BATCH_COUNT);
    assert.equal(outOfOrder.skipped, true);
    assert.equal(outOfOrder.skipReason, "batch_out_of_sequence");

    let last;
    for (let batch = 1; batch < SERVICE_STATUS_BATCH_COUNT; batch += 1) {
      last = await refreshServiceStatusBatch(bucket, {
        batchIndex: batch, runId: "ordered-sweep-0001",
      });
    }
    assert.equal(last.refreshed.length, STATUS_PROVIDERS.length % SERVICE_STATUS_BATCH_SIZE || SERVICE_STATUS_BATCH_SIZE);
    assert.equal(last.providers.length, STATUS_PROVIDERS.length);
    assert.equal(requested.length, STATUS_PROVIDERS.reduce(
      (count, provider) => count + (provider.platform === "incident.io" ? 3 : 2),
      0,
    ));
  });

  it("prevents concurrent visitors from duplicating a live refresh", async () => {
    const bucket = new MemoryBucket();
    const requested = [];
    let releaseFetch;
    const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      await fetchGate;
      return upstreamResponse(url);
    };

    const leader = refreshServiceStatusBatch(bucket, {
      batchIndex: 0, runId: "leader-run-0001",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const follower = await refreshServiceStatusBatch(bucket, {
      batchIndex: 0, runId: "follower-run-0001",
    });
    assert.equal(follower.skipped, true);
    assert.equal(follower.skipReason, "refresh_in_progress");
    assert.equal(requested.length, 5);

    releaseFetch();
    const result = await leader;
    assert.equal(result.refreshed.length, SERVICE_STATUS_BATCH_SIZE);
    assert.equal(requested.length, 12);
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

    const cached = await getServiceStatusDetail(bucket, "chatgpt");
    assert.deepEqual(cached.components, detail.components);
    const again = await refreshServiceStatusProviderDetail(bucket, "chatgpt");
    assert.deepEqual(again.components, detail.components);
    assert.equal(requested.length, 3, "detail cooldown should serve R2 instead of querying upstream again");
  });

  it("prevents concurrent visitors from duplicating the same provider detail request", async () => {
    const bucket = new MemoryBucket();
    const requested = [];
    let releaseFetch;
    const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      await fetchGate;
      return upstreamResponse(url);
    };

    const leader = refreshServiceStatusProviderDetail(bucket, "chatgpt");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(requested.length, 3);

    const follower = await refreshServiceStatusProviderDetail(bucket, "chatgpt");
    assert.equal(follower.id, "chatgpt");
    assert.equal(requested.length, 3);

    releaseFetch();
    const result = await leader;
    assert.equal(result.indicator, "none");
    assert.equal(requested.length, 3);
    const cached = await getServiceStatusDetail(bucket, "chatgpt");
    assert.equal(cached.indicator, "none");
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
      await refreshServiceStatusBatch(bucket, {
        batchIndex: i,
        runId: "initial-good-sweep-01",
      });
    }

    await expireRefreshCooldown(bucket);
    const firstProvider = STATUS_PROVIDERS[0];
    globalThis.fetch = async (url) => {
      if (String(url) === `${firstProvider.api}/api/v2/summary.json`) {
        return new Response("upstream unavailable", { status: 503 });
      }
      return upstreamResponse(url);
    };

    await refreshServiceStatusBatch(bucket, {
      batchIndex: 0,
      runId: "next-good-sweep-0001",
    });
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
