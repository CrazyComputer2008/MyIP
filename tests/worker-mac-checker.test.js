import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  OUI_REGISTRIES,
  countryFromAddress,
  parseCsv,
  parseRegistry,
  describeMac,
  getOuiBlocks,
  getOuiStorageStatus,
  handleMacChecker
} from "../workers/mac-checker.js";

const HEADER = "Registry,Assignment,Organization Name,Organization Address";

const createResponse = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(value) { this.body = value; return this; }
});

describe("Worker MAC checker", () => {
  it("defines valid IEEE source URLs for all registry snapshots", () => {
    assert.equal(OUI_REGISTRIES.length, 5);
    for (const spec of OUI_REGISTRIES) {
      const url = new URL(spec.url);
      assert.equal(url.protocol, "https:");
      assert.equal(url.hostname, "standards-oui.ieee.org");
      assert.ok(url.pathname.endsWith("/" + spec.file));
    }
  });

  it("parses IEEE CSV with quoted commas, doubled quotes and CRLF", () => {
    assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\r\nd,,tail'), [
      ["a", "b, c", 'say "hi"'],
      ["d", "", "tail"]
    ]);
  });

  it("extracts country codes without mistaking Dutch postcode letters", () => {
    assert.equal(countryFromAddress("ESP 237 Eindhoven Noord-Brabant NL 5633 AD"), "NL");
    assert.equal(countryFromAddress("80 West Tasman Drive San Jose CA US 94568"), "US");
  });

  it("validates and parses a registry CSV", () => {
    const spec = { registry: "MA-M", hexLength: 7, min: 1 };
    const csv = "\uFEFF" + HEADER + "\r\n"
      + 'MA-M,F040AF9,"Raspberry Pi, Inc.","Cambridge GB CB4 0DS"\r\n';
    assert.deepEqual(parseRegistry(csv, spec), [[ "F040AF9", {
      registry: "MA-M",
      company: "Raspberry Pi, Inc.",
      address: "Cambridge GB CB4 0DS",
      country: "GB"
    }]]);
    assert.throws(() => parseRegistry("<html>blocked</html>", spec), /unexpected CSV header/);
  });

  it("returns the longest assigned block and correctly derives multicast/local flags", () => {
    const blocks = new Map([
      ["F040AF", { registry: "MA-L", company: "IEEE Registration Authority", address: "Piscataway NJ US 08554", country: "US" }],
      ["F040AF9", { registry: "MA-M", company: "Raspberry Pi Ltd", address: "Cambridge GB CB4 0DS", country: "GB" }],
      ["00005E", { registry: "MA-L", company: "IANA", address: "Los Angeles CA US 90094", country: "US" }],
      ["EA2701", { registry: "CID", company: "Example Corp", address: "Taiwan TW", country: "TW" }]
    ]);

    const small = describeMac(blocks, "F040AF912345");
    assert.equal(small.blockType, "MA-M");
    assert.equal(small.company, "Raspberry Pi Ltd");
    assert.equal(small.blockSize, 1048576);
    assert.equal(small.country, "GB");

    const multicast = describeMac(blocks, "01005E0000FB");
    assert.equal(multicast.company, "IANA");
    assert.equal(multicast.isMulticast, true);
    assert.equal(multicast.blockStart, "01:00:5E:00:00:00");

    const cid = describeMac(blocks, "EA2701000000");
    assert.equal(cid.blockType, "CID");
    assert.equal(cid.isLocal, true);
    assert.equal(cid.isRand, false);
  });

  it("returns 400 for a missing or malformed MAC without touching R2", async () => {
    const bucket = {
      get() { assert.fail("R2 must not be read for invalid input"); }
    };
    for (const [query, status, error] of [
      [{}, 400, "No MAC address provided"],
      [{ mac: "not-a-mac" }, 400, "Invalid MAC address"]
    ]) {
      const res = createResponse();
      await handleMacChecker({ query }, res, { bucket });
      assert.equal(res.statusCode, status);
      assert.equal(res.body.error, error);
    }
  });

  it("never downloads IEEE registries during a lookup; missing R2 snapshots fail read-only", async () => {
    let fetchCalls = 0;
    const bucket = { async get() { return null; } };

    await assert.rejects(
      getOuiBlocks(bucket, async () => {
        fetchCalls++;
        throw new Error("network fetch must not happen during a lookup");
      }),
      /snapshot is missing from R2/
    );
    assert.equal(fetchCalls, 0);
  });

  it("reports the latest scheduled IEEE refresh from the R2 status object", async () => {
    const checkedAt = "2026-12-31T08:00:00.000Z";
    const bucket = {
      async head(key) {
        if (key === "oui-registry-status.json") {
          return { customMetadata: { lastchecked: checkedAt, updatedregistries: "MA-L;CID" } };
        }
        return OUI_REGISTRIES.some((item) => item.file === key) ? {} : null;
      }
    };

    const status = await getOuiStorageStatus(bucket);
    assert.equal(status.ready, true);
    assert.equal(status.files, 5);
    assert.equal(status.checkedAt, checkedAt);
    assert.deepEqual(status.changedRegistries, ["MA-L", "CID"]);
  });

  it("reads all five validated IEEE snapshots from R2 and answers a MAC query", async () => {
    const registryCsv = Object.fromEntries(OUI_REGISTRIES.map((spec) => {
      const rows = Array.from({ length: spec.min }, (_, index) => {
        const assignment = index.toString(16).toUpperCase().padStart(spec.hexLength, "0");
        return spec.registry + "," + assignment + ",Vendor " + index + ",Street City US 12345";
      });
      return [spec.file, HEADER + "\n" + rows.join("\n") + "\n"];
    }));

    const bucket = {
      async get(key) {
        const text = registryCsv[key];
        return text === undefined ? null : {
          uploaded: new Date(),
          text: async () => text
        };
      }
    };
    const res = createResponse();
    await handleMacChecker({ query: { mac: "00:00:00:00:00:00" } }, res, { bucket });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.found, true);
    assert.equal(res.body.blockType, "IAB");
    assert.equal(res.body.country, "US");
  });
});
