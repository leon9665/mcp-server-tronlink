import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  addressToHex,
  hexToAddress,
  extendTransactionExpiration,
} from '../dist/capabilities/tron-crypto.js';

// Real Nile transactions. The expected values were cross-checked with
// TronWeb's txCheck (raw_data ↔ raw_data_hex ↔ txID) when the fixture was made.
const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/nile-transactions.json', import.meta.url), 'utf8'),
);

const sha256Hex = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

for (const [name, { unsigned, extendedBy, expected }] of Object.entries(fixtures)) {
  test(`extendTransactionExpiration rewrites a ${name} transaction consistently`, () => {
    const extended = extendTransactionExpiration(unsigned, extendedBy);

    assert.equal(extended.raw_data.expiration, unsigned.raw_data.expiration + extendedBy);
    assert.equal(extended.raw_data.expiration, expected.expiration);
    assert.equal(extended.raw_data_hex, expected.raw_data_hex);
    assert.equal(extended.txID, expected.txID);
    // txID is always the hash of the bytes that get signed
    assert.equal(extended.txID, sha256Hex(extended.raw_data_hex));
    // nothing but the expiration changes
    assert.deepEqual(
      { ...extended.raw_data, expiration: undefined },
      { ...unsigned.raw_data, expiration: undefined },
    );
  });

  test(`extendTransactionExpiration leaves a ${name} transaction byte-identical when extended by 0`, () => {
    const same = extendTransactionExpiration(unsigned, 0);
    assert.equal(same.raw_data_hex, unsigned.raw_data_hex);
    assert.equal(same.txID, unsigned.txID);
  });

  test(`extendTransactionExpiration does not mutate the ${name} input`, () => {
    const before = structuredClone(unsigned);
    extendTransactionExpiration(unsigned, extendedBy);
    assert.deepEqual(unsigned, before);
  });
}

test('extendTransactionExpiration returns the transaction unchanged when there is nothing to extend', () => {
  const noHex = { txID: 'aa', raw_data: { expiration: 1 } };
  assert.equal(extendTransactionExpiration(noHex, 1000), noHex);

  const noExpiration = { txID: 'aa', raw_data: {}, raw_data_hex: '0a02' };
  assert.equal(extendTransactionExpiration(noExpiration, 1000), noExpiration);

  const noRawData = { txID: 'aa' };
  assert.equal(extendTransactionExpiration(noRawData, 1000), noRawData);
});

test('extendTransactionExpiration rejects malformed raw_data_hex instead of signing garbage', () => {
  const { unsigned } = fixtures.transfer;
  const truncated = { ...unsigned, raw_data_hex: unsigned.raw_data_hex.slice(0, -10) };
  assert.throws(() => extendTransactionExpiration(truncated, 1000), /Malformed transaction/);
});

test('address helpers round-trip between base58 and hex', () => {
  const base58 = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
  const hex = addressToHex(base58);
  assert.equal(hex, '41a614f803b6fd780986a42c78ec9c7f77e6ded13c');
  assert.equal(hexToAddress(hex), base58);
});
