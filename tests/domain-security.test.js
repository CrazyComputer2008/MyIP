import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  normalizeTxt,
  classifyTxt,
  classifyDnssec,
} from "../workers/domain-security.js";

describe("normalizeTxt", () => {
  it("joins quoted TXT chunks and strips DNS JSON quotes", () => {
    assert.deepEqual(normalizeTxt([
      { data: '"v=spf1 include:_spf.example.com" " -all"' },
      { data: '"v=DMARC1; p=reject"' }
    ]), ["v=spf1 include:_spf.example.com -all", "v=DMARC1; p=reject"]);
  });

  it("ignores malformed and empty TXT entries", () => {
    assert.deepEqual(normalizeTxt([null, {}, { data: "" }, { data: 1 }]), []);
  });
});

describe("classifyTxt", () => {
  const spf = /^v=spf1\b/i;
  it("distinguishes missing, single and multiple records", () => {
    assert.equal(classifyTxt([], spf).status, "missing");
    assert.equal(classifyTxt([{ data: '"v=spf1 -all"' }], spf).status, "present");
    assert.equal(classifyTxt([
      { data: '"v=spf1 -all"' },
      { data: '"v=spf1 ~all"' }
    ], spf).status, "multiple");
  });
});

describe("classifyDnssec", () => {
  it("distinguishes signed, unsigned and validation failure", () => {
    assert.equal(classifyDnssec({ status: "ok", ad: true }), "validated");
    assert.equal(classifyDnssec({ status: "ok", ad: false }), "unvalidated");
    assert.equal(classifyDnssec({ status: "nodata" }), "unsigned");
    assert.equal(classifyDnssec({ status: "servfail" }), "validation_error");
    assert.equal(classifyDnssec({ status: "timeout" }), "unavailable");
  });
});
