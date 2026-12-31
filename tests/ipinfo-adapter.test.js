import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { modifyJsonForIpInfo } from "../api/ipinfo.js";

describe("IPinfo.io adapter", () => {
  it("maps the provider response into the canonical IP detail shape", () => {
    assert.deepEqual(modifyJsonForIpInfo({
      ip: "8.8.8.8",
      city: "Mountain View",
      region: "California",
      country: "US",
      loc: "37.4056,-122.0775",
      org: "AS15169 Google LLC"
    }), {
      ip: "8.8.8.8",
      city: "Mountain View",
      region: "California",
      country: "US",
      country_name: "US",
      country_code: "US",
      latitude: 37.4056,
      longitude: -122.0775,
      asn: "AS15169",
      org: "Google LLC"
    });
  });

  it("handles a response without location and organization fields", () => {
    const result = modifyJsonForIpInfo({ ip: "8.8.8.8" });
    assert.equal(result.latitude, "N/A");
    assert.equal(result.longitude, "N/A");
    assert.equal(result.asn, "N/A");
    assert.equal(result.org, "N/A");
  });

  it("accepts zero coordinates rather than treating them as missing", () => {
    const result = modifyJsonForIpInfo({ ip: "1.1.1.1", loc: "0,0" });
    assert.equal(result.latitude, 0);
    assert.equal(result.longitude, 0);
  });
});
