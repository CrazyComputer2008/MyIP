import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseApiKeys, pickRandomApiKey } from "../common/api-keys.js";

describe("optional API key helpers", () => {
  it("splits comma-separated keys and trims empty entries", () => {
    assert.deepEqual(parseApiKeys(" alpha, beta ,,", " gamma "), ["alpha", "beta", "gamma"]);
  });

  it("returns null when no usable key is configured", () => {
    assert.deepEqual(parseApiKeys(undefined, " ,  "), []);
    assert.equal(pickRandomApiKey(undefined, " ,  "), null);
  });

  it("selects one configured key without changing the supplied values", () => {
    const values = ["alpha", " beta "];
    assert.ok(["alpha", "beta"].includes(pickRandomApiKey(...values)));
    assert.deepEqual(values, ["alpha", " beta "]);
  });
});
