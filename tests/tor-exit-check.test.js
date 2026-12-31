import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  reverseIPv4ForTorDns,
  classifyTorDnsAnswer,
} from "../workers/tor-exit-check.js";

describe("reverseIPv4ForTorDns", () => {
  it("builds the TorDNSEL reverse lookup name", () => {
    assert.equal(reverseIPv4ForTorDns("1.2.3.4"), "4.3.2.1.dnsel.torproject.org");
  });

  it("rejects invalid, private and IPv6 addresses", () => {
    for (const ip of ["", "999.1.1.1", "10.0.0.1", "192.168.1.1", "2001:4860:4860::8888"]) {
      assert.equal(reverseIPv4ForTorDns(ip), null, ip);
    }
  });
});

describe("classifyTorDnsAnswer", () => {
  it("recognizes TorDNSEL matches", () => {
    assert.equal(classifyTorDnsAnswer({ Status: 0, Answer: [{ type: 1, data: "127.0.0.2" }] }), "listed");
  });

  it("recognizes NXDOMAIN and empty answers as not listed", () => {
    assert.equal(classifyTorDnsAnswer({ Status: 3, Answer: [] }), "not_listed");
    assert.equal(classifyTorDnsAnswer({ Status: 0, Answer: [] }), "not_listed");
  });

  it("treats resolver errors as unavailable", () => {
    assert.equal(classifyTorDnsAnswer({ Status: 2, Answer: [] }), "unavailable");
    assert.equal(classifyTorDnsAnswer(null), "unavailable");
  });
});
