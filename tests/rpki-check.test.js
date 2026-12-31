import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  normalizeASN,
  normalizeOriginASNs,
  normalizeRPKIState,
} from '../workers/rpki-check.js';

describe('normalizeASN', () => {
  it('accepts numeric and AS-prefixed origin identifiers', () => {
    assert.equal(normalizeASN(13335), '13335');
    assert.equal(normalizeASN('13335'), '13335');
    assert.equal(normalizeASN('AS13335'), '13335');
    assert.equal(normalizeASN('as65536'), '65536');
  });

  it('rejects malformed and out-of-range ASNs', () => {
    for (const value of ['', 'AS', 'AS-1', '-1', '1.2', '4294967296', 0, null, {}]) {
      assert.equal(normalizeASN(value), null, String(value));
    }
  });
});

describe('normalizeOriginASNs', () => {
  it('normalizes and de-duplicates the RIPEstat origin list', () => {
    assert.deepEqual(normalizeOriginASNs(['13335', 'AS13335', 15169, null]), ['13335', '15169']);
  });

  it('handles missing or malformed lists', () => {
    assert.deepEqual(normalizeOriginASNs(null), []);
    assert.deepEqual(normalizeOriginASNs('13335'), []);
  });
});

describe('normalizeRPKIState', () => {
  it('preserves the four RIPEstat RPKI states', () => {
    for (const state of ['valid', 'invalid_asn', 'invalid_length', 'unknown']) {
      assert.equal(normalizeRPKIState(state), state);
    }
  });

  it('marks unexpected values as unavailable', () => {
    assert.equal(normalizeRPKIState('maintenance'), 'unavailable');
    assert.equal(normalizeRPKIState(undefined), 'unavailable');
  });
});
