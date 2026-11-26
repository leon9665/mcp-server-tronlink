import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

// Base58 alphabet (no 0, O, I, l)
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/**
 * Base58Check encode a payload (e.g. 21-byte TRON address).
 *
 *  1. Double SHA-256 of payload → first 4 bytes = checksum
 *  2. Append checksum to payload → (payload.length + 4) bytes
 *  3. Base58-encode the result
 *  4. Leading zero bytes each become '1' in the output
 */
export function base58CheckEncode(payload: Uint8Array): string {
  const first = sha256(payload);
  const second = sha256(first);
  const checksum = second.slice(0, 4);

  const data = new Uint8Array(payload.length + 4);
  data.set(payload);
  data.set(checksum, payload.length);

  return base58Encode(data);
}

/**
 * Base58Check decode (e.g. a T-address → 21 bytes).
 *
 * Reverses base58CheckEncode; validates the 4-byte checksum.
 */
export function base58CheckDecode(address: string): Uint8Array {
  const data = base58Decode(address);
  if (data.length < 5) {
    throw new Error('Base58Check: data too short');
  }

  const payload = data.slice(0, data.length - 4);
  const checksum = data.slice(data.length - 4);

  const first = sha256(payload);
  const second = sha256(first);
  const expected = second.slice(0, 4);

  for (let i = 0; i < 4; i++) {
    if (checksum[i] !== expected[i]) {
      throw new Error('Base58Check: invalid checksum');
    }
  }

  return payload;
}

/**
 * Convert a base58 TRON address to its 21-byte hex representation.
 *
 * Example: "TVGcWWdJn9EnJP1LHCJDQaVCEcGsapKrVF" → "41..."
 */
export function addressToHex(base58Address: string): string {
  const payload = base58CheckDecode(base58Address);
  return bytesToHex(payload);
}

/**
 * Convert a 21-byte hex address to its base58 TRON address.
 *
 * Example: "41..." → "TVGcWWdJn9EnJP1LHCJDQaVCEcGsapKrVF"
 */
export function hexToAddress(hexAddress: string): string {
  const payload = hexToBytes(hexAddress);
  return base58CheckEncode(payload);
}

/**
 * Throw unless `value` is a base58 TRON address ("T…") with a valid checksum.
 * Transactions are built with `visible: true`, where the node accepts base58
 * only, so 41-prefixed hex and EVM-style "0x…" addresses are rejected.
 */
export function assertTronAddress(field: string, value: unknown): asserts value is string {
  if (typeof value === 'string') {
    if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(value)) {
      try {
        const payload = base58CheckDecode(value);
        if (payload.length === 21 && payload[0] === 0x41) return;
      } catch {
        // invalid checksum
      }
    }
  }
  throw new Error(
    `Invalid ${field}: ${JSON.stringify(value)} is not a TRON address ` +
    '(expected base58 "T…" with a valid checksum).',
  );
}

// ── Transaction expiration ─────────────────────────────────

/** Read a protobuf varint at `pos`. Returns [value, next position]. */
function readVarint(bytes: Uint8Array, pos: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  for (;;) {
    if (pos >= bytes.length) throw new Error('Malformed transaction: truncated varint');
    const byte = bytes[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [value, pos];
    shift += 7n;
  }
}

function encodeVarint(value: bigint): number[] {
  const out: number[] = [];
  while (value > 0x7fn) {
    out.push(Number(value & 0x7fn) | 0x80);
    value >>= 7n;
  }
  out.push(Number(value));
  return out;
}

/** Field number of `expiration` in the Transaction.raw protobuf message. */
const RAW_EXPIRATION_FIELD = 8;

/**
 * Push a transaction's expiration back by `extendMs`.
 *
 * Full nodes build transactions that expire ~60 seconds later, which is too
 * short when a person has to review and confirm the signature in a wallet.
 * The expiration is part of the signed payload, so raw_data, raw_data_hex and
 * txID are all rewritten consistently. Must be called before signing.
 *
 * Returns the transaction unchanged if it has no expiration to extend.
 */
export function extendTransactionExpiration(
  tx: Record<string, unknown>,
  extendMs: number,
): Record<string, unknown> {
  const rawData = tx.raw_data as Record<string, unknown> | undefined;
  const rawHex = tx.raw_data_hex;
  if (!rawData || typeof rawData.expiration !== 'number' || typeof rawHex !== 'string') return tx;

  const expiration = rawData.expiration + extendMs;
  const bytes = hexToBytes(rawHex);
  const out: number[] = [];
  let replaced = false;
  let pos = 0;

  // Walk the top-level fields of Transaction.raw and rewrite only `expiration`
  while (pos < bytes.length) {
    const start = pos;
    const [tag, afterTag] = readVarint(bytes, pos);
    const field = Number(tag >> 3n);
    const wireType = Number(tag & 7n);

    let end: number;
    if (wireType === 0) {
      [, end] = readVarint(bytes, afterTag);
    } else if (wireType === 2) {
      const [length, afterLength] = readVarint(bytes, afterTag);
      end = afterLength + Number(length);
    } else if (wireType === 1) {
      end = afterTag + 8;
    } else if (wireType === 5) {
      end = afterTag + 4;
    } else {
      throw new Error(`Malformed transaction: unsupported wire type ${wireType}`);
    }
    if (end > bytes.length) throw new Error('Malformed transaction: truncated field');

    if (field === RAW_EXPIRATION_FIELD && wireType === 0) {
      out.push(...bytes.subarray(start, afterTag), ...encodeVarint(BigInt(expiration)));
      replaced = true;
    } else {
      out.push(...bytes.subarray(start, end));
    }
    pos = end;
  }
  if (!replaced) return tx;

  const newRaw = Uint8Array.from(out);
  return {
    ...tx,
    raw_data: { ...rawData, expiration },
    raw_data_hex: bytesToHex(newRaw),
    txID: bytesToHex(sha256(newRaw)),
  };
}

/**
 * Make sure a transaction built by the node is the one its txID names:
 * TronLink signs the txID, so it must be the hash of the raw transaction.
 */
export function assertTransactionId(tx: Record<string, unknown>): void {
  const { txID, raw_data_hex: rawHex } = tx;
  if (typeof txID !== 'string' || typeof rawHex !== 'string' || !/^([0-9a-fA-F]{2})+$/.test(rawHex)) {
    throw new Error('The node returned a transaction without a txID or raw data; nothing was signed.');
  }
  if (bytesToHex(sha256(hexToBytes(rawHex))) !== txID.toLowerCase()) {
    throw new Error('The node returned a transaction whose txID does not match its raw data; nothing was signed.');
  }
}

// ── Internal Base58 helpers ────────────────────────────────

function base58Encode(data: Uint8Array): string {
  // Count leading zeros
  let leadingZeros = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0) {
      leadingZeros++;
    } else {
      break;
    }
  }

  // Convert byte array to a big integer, then repeatedly divmod by 58
  // We work with a mutable copy as an array of numbers for division.
  const bytes = Array.from(data);
  const result: number[] = [];

  while (bytes.length > 0) {
    let remainder = 0;
    const next: number[] = [];
    for (let i = 0; i < bytes.length; i++) {
      const value = bytes[i] + remainder * 256;
      const digit = (value / 58) | 0;
      remainder = value % 58;
      if (next.length > 0 || digit > 0) {
        next.push(digit);
      }
    }
    result.unshift(remainder);
    bytes.length = 0;
    bytes.push(...next);
  }

  // Each leading zero byte becomes '1'
  const prefix = BASE58_ALPHABET[0].repeat(leadingZeros);
  return prefix + result.map((d) => BASE58_ALPHABET[d]).join('');
}

function base58Decode(str: string): Uint8Array {
  if (str.length === 0) {
    return new Uint8Array(0);
  }

  // Build a map for O(1) lookups
  const alphabetMap = new Map<string, number>();
  for (let i = 0; i < BASE58_ALPHABET.length; i++) {
    alphabetMap.set(BASE58_ALPHABET[i], i);
  }

  // Count leading '1's (they represent leading zero bytes)
  let leadingOnes = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '1') {
      leadingOnes++;
    } else {
      break;
    }
  }

  // Convert base58 digits to a byte array via repeated multiply-and-add
  const size = ((str.length * 733) / 1000 + 1) | 0; // log(58)/log(256) ≈ 0.733
  const output = new Uint8Array(size);

  for (let i = 0; i < str.length; i++) {
    const charValue = alphabetMap.get(str[i]);
    if (charValue === undefined) {
      throw new Error(`Base58: invalid character '${str[i]}'`);
    }

    let carry = charValue;
    for (let j = size - 1; j >= 0; j--) {
      carry += 58 * output[j];
      output[j] = carry & 0xff;
      carry >>= 8;
    }
  }

  // Strip leading zeros from conversion, then prepend leading-ones zeros
  let startIndex = 0;
  while (startIndex < output.length && output[startIndex] === 0) {
    startIndex++;
  }

  const result = new Uint8Array(leadingOnes + (output.length - startIndex));
  // leading zeros are already 0
  result.set(output.slice(startIndex), leadingOnes);
  return result;
}
