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
  // (bytes without one: left as they are — the node takes no transaction without an
  // expiration, and one created for co-signers is held to it by assertRawTransfer)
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

/** The fields of a protobuf message, in order: a varint's value, or a length-delimited field's bytes. */
function readFields(bytes: Uint8Array): Array<{ field: number; value: bigint | Uint8Array }> {
  const fields: Array<{ field: number; value: bigint | Uint8Array }> = [];
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, afterTag] = readVarint(bytes, pos);
    const wireType = Number(tag & 7n);
    if (wireType === 0) {
      const [value, end] = readVarint(bytes, afterTag);
      fields.push({ field: Number(tag >> 3n), value });
      pos = end;
    } else if (wireType === 2) {
      const [length, afterLength] = readVarint(bytes, afterTag);
      const end = afterLength + Number(length);
      if (end > bytes.length) throw new Error('Malformed transaction: truncated field');
      fields.push({ field: Number(tag >> 3n), value: bytes.slice(afterLength, end) });
      pos = end;
    } else {
      throw new Error(`Malformed transaction: unsupported wire type ${wireType}`);
    }
  }
  return fields;
}

/**
 * Make sure the raw bytes of a transaction — what its txID is the hash of,
 * and so what is signed — are one TRX transfer, the one asked for. A
 * transaction handed to co-signers is not put to this wallet first, which
 * would hold its bytes to what it shows: this does, by reading them
 * (Transaction.raw: expiration = 8, data = 10, contract = 11; Contract: type = 1, parameter = 2 — its
 * value = 2 —, Permission_id = 5; TransferContract: owner = 1, to = 2,
 * amount = 3). Each must be there once; a field left out is at its default.
 */
export function assertRawTransfer(rawHex: string, asked: { owner: string; to: string; amount: number; permissionId: number; expiration: number }): void {
  const one = (fields: ReturnType<typeof readFields>, field: number) => {
    const found = fields.filter((f) => f.field === field);
    if (found.length > 1) throw new Error(`field ${field} is there ${found.length} times`);
    return found[0]?.value;
  };
  const bytesOf = (value: bigint | Uint8Array | undefined) => (value instanceof Uint8Array ? value : new Uint8Array());
  const numberOf = (value: bigint | Uint8Array | undefined) => (typeof value === 'bigint' ? value : 0n);
  let differ: string[];
  try {
    const raw = readFields(hexToBytes(rawHex));
    const contract = readFields(bytesOf(one(raw, 11)));
    const parameter = readFields(bytesOf(one(contract, 2)));
    const transfer = readFields(bytesOf(one(parameter, 2)));
    differ = [
      numberOf(one(raw, RAW_EXPIRATION_FIELD)) !== BigInt(asked.expiration) && 'expiration',
      bytesOf(one(raw, 10)).length > 0 && 'data (a memo)',
      new TextDecoder().decode(bytesOf(one(parameter, 1))) !== 'type.googleapis.com/protocol.TransferContract' && 'its type',
      numberOf(one(contract, 1)) !== 1n && 'its kind',
      bytesToHex(bytesOf(one(transfer, 1))) !== addressToHex(asked.owner) && 'owner_address',
      bytesToHex(bytesOf(one(transfer, 2))) !== addressToHex(asked.to) && 'to_address',
      numberOf(one(transfer, 3)) !== BigInt(asked.amount) && 'amount',
      numberOf(one(contract, 5)) !== BigInt(asked.permissionId) && 'Permission_id',
    ].filter((name): name is string => typeof name === 'string');
  } catch (error) {
    differ = [error instanceof Error ? error.message : String(error)];
  }
  if (differ.length > 0) {
    throw new Error(`The raw transaction the node returned — what would be signed — is not the transfer it shows (${differ.join(', ')})`);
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

/** The id of a transaction as a block lists it: the hash of its raw data (none if that is missing). */
export function blockTransactionId(tx: any): string | undefined {
  const rawHex = tx?.raw_data_hex;
  return typeof rawHex === 'string' && /^([0-9a-fA-F]{2})+$/.test(rawHex) ? bytesToHex(sha256(hexToBytes(rawHex))) : undefined;
}

/** java-tron's Transaction.Result.contractResult, by name. */
const CONTRACT_RESULTS = ['DEFAULT', 'SUCCESS', 'REVERT', 'BAD_JUMP_DESTINATION', 'OUT_OF_MEMORY', 'PRECOMPILED_CONTRACT', 'STACK_TOO_SMALL',
  'STACK_TOO_LARGE', 'ILLEGAL_OPERATION', 'STACK_OVERFLOW', 'OUT_OF_ENERGY', 'OUT_OF_TIME', 'JVM_STACK_OVER_FLOW', 'UNKNOWN', 'TRANSFER_FAILED', 'INVALID_CODE'];

function lengthDelimited(field: number, data: Uint8Array): number[] {
  return [...encodeVarint(BigInt((field << 3) | 2)), ...encodeVarint(BigInt(data.length)), ...data];
}

/**
 * The root a block header names (txTrieRoot) for the transactions a node
 * listed in it: the Merkle tree of the hashes of the whole transactions
 * (raw data = 1, signatures = 2, results = 5), a node without a sibling
 * taken up as it is. A block a node lists with transactions left out does
 * not match its header. Undefined for a transaction whose result carries
 * more than this knows how to write back (then completeness is not known).
 */
export function transactionsRoot(transactions: any[]): string | undefined {
  if (transactions.length === 0) return '0'.repeat(64);
  let level: Uint8Array[] = [];
  for (const tx of transactions) {
    if (typeof tx?.raw_data_hex !== 'string' || !/^([0-9a-fA-F]{2})*$/.test(tx.raw_data_hex)) return undefined;
    const bytes = [...lengthDelimited(1, hexToBytes(tx.raw_data_hex))];
    for (const signature of tx.signature ?? []) {
      if (typeof signature !== 'string' || !/^([0-9a-fA-F]{2})*$/.test(signature)) return undefined;
      bytes.push(...lengthDelimited(2, hexToBytes(signature)));
    }
    for (const result of tx.ret ?? []) {
      if (Object.keys(result ?? {}).some((key) => key !== 'contractRet')) return undefined;
      const code = result.contractRet === undefined ? 0 : CONTRACT_RESULTS.indexOf(result.contractRet);
      if (code < 0) return undefined;
      bytes.push(...lengthDelimited(5, new Uint8Array(code ? [3 << 3, ...encodeVarint(BigInt(code))] : [])));
    }
    level.push(sha256(new Uint8Array(bytes)));
  }
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? sha256(new Uint8Array([...level[i], ...level[i + 1]])) : level[i]);
    }
    level = next;
  }
  return bytesToHex(level[0]);
}
