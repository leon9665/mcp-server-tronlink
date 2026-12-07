import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { OutcomeUnknownError, TronLinkOnChainCapability, withoutFailurePrefix } from '../dist/capabilities/on-chain.js';
import { addressToHex, transactionsRoot } from '../dist/capabilities/tron-crypto.js';
import { runWithRequestSignal } from '../dist/wallet.js';

const A = 'TE1T2K12pGx6fHhQLvuZC5vNYGcEDPfaGg';
const B = 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr';
const TOKEN = 'TF17BgPaZYbz8oxbjhriubPDsA7ArKoLX3';
const TRX_PLACEHOLDER = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';
import { createHash } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3.js';

/** Raw transactions by txID: a txID is the hash of the raw transaction, and that is checked before signing. */
const RAW_BY_TX_ID = new Map();
function txIdOf(rawHex) {
  const txId = createHash('sha256').update(Buffer.from(rawHex, 'hex')).digest('hex');
  RAW_BY_TX_ID.set(txId, rawHex);
  return txId;
}
/**
 * The contract a node builds for a request, as java-tron writes it: the
 * fields as they were sent (addresses in base58), those at their default
 * (0, false, BANDWIDTH) left out; a contract call's data is the function's
 * selector and its parameters.
 */
function builtContract(target, body) {
  const kinds = {
    '/wallet/createtransaction': ['TransferContract', ['owner_address', 'to_address', 'amount']],
    '/wallet/transferasset': ['TransferAssetContract', ['owner_address', 'to_address', 'asset_name', 'amount']],
    '/wallet/freezebalancev2': ['FreezeBalanceV2Contract', ['owner_address', 'frozen_balance', 'resource']],
    '/wallet/unfreezebalancev2': ['UnfreezeBalanceV2Contract', ['owner_address', 'unfreeze_balance', 'resource']],
    '/wallet/delegateresource': ['DelegateResourceContract', ['owner_address', 'receiver_address', 'balance', 'resource', 'lock', 'lock_period']],
    '/wallet/undelegateresource': ['UnDelegateResourceContract', ['owner_address', 'receiver_address', 'balance', 'resource']],
    '/wallet/triggersmartcontract': ['TriggerSmartContract', ['owner_address', 'contract_address', 'call_value']],
    '/wallet/accountpermissionupdate': ['AccountPermissionUpdateContract', ['owner_address', 'owner', 'actives']],
  };
  const path = Object.keys(kinds).find((p) => new URL(target).pathname === p);
  if (!path || !body) return undefined;
  const [type, fields] = kinds[path];
  const isDefault = (v) => v === undefined || v === 0 || v === false || v === 'BANDWIDTH';
  const value = Object.fromEntries(fields.filter((field) => !isDefault(body[field])).map((field) => [field, body[field]]));
  if (type === 'TriggerSmartContract') value.data = Buffer.from(keccak_256(Buffer.from(body.function_selector))).toString('hex').slice(0, 8) + (body.parameter ?? '');
  return { parameter: { value, type_url: `type.googleapis.com/protocol.${type}` }, type, ...(body.Permission_id ? { Permission_id: body.Permission_id } : {}) };
}
/** A stubbed transaction left without contents gets those of the request, as a node would build it. */
function withContract(tx, target, body) {
  if (tx && typeof tx === 'object' && Array.isArray(tx.raw_data?.contract) && tx.raw_data.contract.length === 0) {
    const contract = builtContract(target, body);
    if (contract) tx.raw_data.contract = [contract];
  }
}
/** A contract call is built with the fee limit it was asked with, as a node would (unless the stub sets its own). */
function withFeeLimit(tx, target, body) {
  if (tx?.raw_data && target.includes('/wallet/triggersmartcontract') && body?.fee_limit !== undefined && !('fee_limit' in tx.raw_data)) {
    tx.raw_data.fee_limit = body.fee_limit;
  }
}
/** The raw bytes (hex) of a transaction that is one TRX transfer, as a node encodes it. */
function rawTransfer(owner, to, amount, permission, expiration = 1000) {
  const varint = (n) => { const out = []; for (n = BigInt(n); n > 0x7fn; n >>= 7n) out.push(Number(n & 0x7fn) | 0x80); return [...out, Number(n)]; };
  const bytes = (field, payload) => [...varint((field << 3) | 2), ...varint(payload.length), ...payload];
  const number = (field, value) => [...varint(field << 3), ...varint(value)];
  const transfer = [...bytes(1, Buffer.from(addressToHex(owner), 'hex')), ...bytes(2, Buffer.from(addressToHex(to), 'hex')), ...number(3, amount)];
  const parameter = [...bytes(1, Buffer.from('type.googleapis.com/protocol.TransferContract')), ...bytes(2, transfer)];
  const contract = [...number(1, 1), ...bytes(2, parameter), ...(permission ? number(5, permission) : [])];
  return Buffer.from([...bytes(1, [0xab, 0xab]), ...number(8, expiration), ...bytes(11, contract)]).toString('hex');
}
/** Give a stubbed transaction the raw data its txID stands for, as a node would. */
function withRawData(tx) {
  if (tx && typeof tx === 'object' && RAW_BY_TX_ID.has(tx.txID) && !('raw_data_hex' in tx)) {
    tx.raw_data_hex = RAW_BY_TX_ID.get(tx.txID);
  }
}

const TX_ID = txIdOf('0a02abab');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (body) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const NILE_GENESIS = '0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc';
const MAINNET_GENESIS = '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc';

/** The account a TronGrid /v1/accounts/<address> request asks about: its answer names it. */
const accountIn = (url) => new URL(url).pathname.split('/')[3];

/**
 * Replace fetch with handlers keyed by a URL fragment. Unmatched requests fail the test.
 * The node identifies itself as Nile unless a route says otherwise.
 */
function stubFetch(routes) {
  routes = { getblockbynum: () => ({ blockID: NILE_GENESIS }), ...routes };
  // The latest block (its header) is as recent as this machine's clock, unless a route answers it
  if (!Object.keys(routes).some((fragment) => '/wallet/getblock'.includes(fragment))) {
    routes['/wallet/getblock'] = () => ({ block_header: { raw_data: { timestamp: Date.now() } } });
  }
  // A contract call is waited for until it has run: unless a test says otherwise, it has, at once
  if (!Object.keys(routes).some((fragment) => '/wallet/gettransactioninfobyid'.includes(fragment))) {
    routes['/wallet/gettransactioninfobyid'] = (body) => ({ id: body.value, blockNumber: 1, receipt: { result: 'SUCCESS' } });
  }
  // Swaps check the TRX balance first; unless a test says otherwise, it is ample (listed last, after getaccountresource)
  // …and the account has the default active permission (2)
  if (!('/wallet/getaccount' in routes)) routes['/wallet/getaccount'] = (body) => ({ address: body.address, balance: 1e15, active_permission: [{ id: 2, operations: '7fff1fc0033ec00f000000000000000000000000000000000000000000000000' }] });
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    requests.push({ url: target, body });
    // Sends and swaps check the token balance first; unless a test answers it (`balanceOf`), it is ample
    if (body?.function_selector === 'balanceOf(address)') {
      const answer = routes.balanceOf ? await routes.balanceOf(body) : { constant_result: ['f'.repeat(32).padStart(64, '0')] };
      return json({ result: { result: true }, ...answer });
    }
    // A V3 swap is simulated before it is signed, and a pool the quote service does not quote is looked up:
    // unless a test answers them (`simulated`, `v3Pool`), the swap would deliver plenty, and there is no such pool
    if (target.includes('triggerconstantcontract') && /^(multicall|exactInputSingle)\(/.test(body?.function_selector ?? '')) {
      const answer = routes.simulated ? await routes.simulated(body) : { out: 1n << 100n };
      const word = (n) => BigInt(n).toString(16).padStart(64, '0');
      const out = answer.out === undefined ? undefined : body.function_selector.startsWith('multicall')
        ? word(32) + word(2) + word(64) + word(128) + word(32) + word(answer.out) + word(0) : word(answer.out);
      return json({ result: { result: true }, ...(out === undefined ? {} : { constant_result: [out] }), ...answer.response });
    }
    if (target.includes('triggerconstantcontract') && ['factory()', 'getPool(address,address,uint24)'].includes(body?.function_selector)) {
      const pool = body.function_selector === 'factory()' ? addressToHex(TOKEN) : routes.v3Pool ? await routes.v3Pool(body) : undefined;
      return json({ result: { result: true }, constant_result: [(pool ? pool.slice(2) : '').padStart(64, '0')] });
    }
    // The record of final blocks is the node's own, unless a test answers it: every block is final at once
    const answered = (path) => Object.keys(routes).some((fragment) => !['simulated', 'v3Pool'].includes(fragment) && path.includes(fragment));
    const asked = answered(target) ? target : target.replace('/walletsolidity/', '/wallet/');
    for (const [fragment, handler] of Object.entries(routes)) {
      if (['simulated', 'v3Pool'].includes(fragment) || !asked.includes(fragment)) continue;
      const answer = await handler(body, target);
      withRawData(answer);
      withRawData(answer?.transaction);
      withContract(answer, target, body);
      withContract(answer?.transaction, target, body);
      withFeeLimit(answer?.transaction, target, body);
      // The Router API quotes the amount it was asked for, unless a test sets `keepAmountInRaw`
      if (target.includes('routerUniversal') && Array.isArray(answer?.data) && !answer.keepAmountInRaw) {
        const amountIn = new URL(target).searchParams.get('amountIn');
        answer.data = answer.data.map((route) => ({ ...route, amountInRaw: amountIn }));
      }
      // A constant call that returns a value reports success, as TronGrid does
      if (target.includes('triggerconstantcontract') && answer?.constant_result && !answer.result) {
        return json({ result: { result: true }, ...answer });
      }
      return json(answer);
    }
    throw new Error(`unexpected request: ${target}`);
  };
  return requests;
}

/** A wallet that signs instantly, standing in for TronLink. */
function fakeWallet(overrides = {}) {
  const wallet = {
    addressCalls: 0,
    signed: [],
    getAddress: async () => {
      wallet.addressCalls++;
      return A;
    },
    signTransaction: async (tx) => {
      wallet.signed.push(tx);
      return { ...tx, signature: ['sig'] };
    },
    ...overrides,
  };
  return wallet;
}

const capabilityWith = (wallet = fakeWallet(), extra = {}) =>
  new TronLinkOnChainCapability({
    wallet,
    tronGridUrl: 'https://nile.trongrid.io',
    network: 'tron:nile',
    ...extra,
  });

// ── Slippage ────────────────────────────────────────────

const swapParams = (slippage, action = 'execute') => ({
  action,
  from_token: 'TRX',
  to_token: TOKEN,
  amount: '1000000',
  slippage,
});

for (const bad of [100, 150, 5.01, 0, 0.001, -1, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
  test(`swap rejects slippage ${JSON.stringify(bad) ?? String(bad)} before any request`, async () => {
    const requests = stubFetch({});
    const capability = capabilityWith();
    await assert.rejects(capability.swap(swapParams(bad)), /Invalid slippage/);
    await assert.rejects(capability.swapV3(swapParams(bad)), /Invalid slippage/);
    assert.equal(requests.length, 0);
  });
}

test('swap honours a configured slippage ceiling', async () => {
  stubFetch({});
  await assert.rejects(
    capabilityWith(fakeWallet(), { maxSlippagePercent: 1 }).swap(swapParams(2)),
    /Must be a percentage between 0\.01 and 1\./,
  );
});

/** Run a V2 TRX→token swap against a 1,000,000 quote and return the minimum output it encodes. */
async function encodedMinOut(slippage, extra) {
  let parameter;
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{
        amountIn: '1', amountInRaw: '1000000', amountOut: '1', amountOutRaw: '1000000',
        tokens: [TRX_PLACEHOLDER, TOKEN], symbols: ['TRX', 'JST'], poolVersions: ['v2'], impact: '0',
      }],
    }),
    triggersmartcontract: (body) => {
      parameter = body.parameter;
      return { transaction: { txID: TX_ID, raw_data: { contract: [] } } };
    },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });
  await capabilityWith(fakeWallet(), extra).swap(swapParams(slippage));
  // swapExactETHForTokens(amountOutMin, ...): amountOutMin is the first word
  return BigInt('0x' + parameter.slice(0, 64));
}

for (const [slippage, expected] of [
  [undefined, 995000n], // default 0.5%
  [0.5, 995000n],
  [0.01, 999900n],
  [0.04, 999600n], // used to round down to zero tolerance
  [1, 990000n],
  [5, 950000n],
]) {
  test(`swap with slippage ${slippage} sets a minimum output of ${expected}`, async () => {
    assert.equal(await encodedMinOut(slippage), expected);
  });
}

test('swap allows a higher slippage only when the ceiling is raised', async () => {
  assert.equal(await encodedMinOut(10, { maxSlippagePercent: 20 }), 900000n);
});

// ── Wallet use ──────────────────────────────────────────

test('reads with an explicit address do not touch the wallet', async () => {
  stubFetch({
    getcanwithdrawunfreezeamount: () => ({}),
    '/wallet/getaccount': (body) => ({ address: body.address, balance: 5 }),
    '/wallet/getaccountresource': () => ({}),
    '/v1/accounts/': () => ({ data: [] }),
  });
  const wallet = fakeWallet();
  const capability = capabilityWith(wallet);

  await capability.getAccount(B);
  await capability.getTokens(B);
  await capability.getStakingInfo(B);
  await capability.getHistory({ address: B });
  assert.equal(wallet.addressCalls, 0);

  await capability.getAccount();
  assert.equal(wallet.addressCalls, 1);
});

test('a multi-step swap builds every step for the account it started with', async () => {
  const owners = [];
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{
        amountIn: '1', amountInRaw: '1000000', amountOut: '1', amountOutRaw: '1000000',
        tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'], impact: '0',
      }],
    }),
    triggerconstantcontract: allowanceOnceApproved(),
    triggersmartcontract: (body) => {
      owners.push(body.owner_address);
      return {
        transaction: {
          txID: TX_ID,
          raw_data: { contract: [] },
        },
      };
    },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
    gettransactioninfobyid: () => ({ id: TX_ID, receipt: { result: 'SUCCESS' } }),
  });
  // TronLink switches to B after the swap has started
  const answers = [A];
  const wallet = fakeWallet({
    getAddress: async () => {
      wallet.addressCalls++;
      return answers.shift() ?? B;
    },
  });
  const result = await capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000000' });

  assert.equal(result.success, true);
  // executed, as a program can read: "pending" when the result is not known yet
  assert.equal(result.status, 'confirmed');
  assert.deepEqual(owners, [A, A]); // the approval and the swap
  assert.equal(wallet.addressCalls, 1);
  assert.equal(wallet.signed.length, 2);
});

test('resource query lists delegations to every receiver, optionally by resource', async () => {
  const C = 'TNRumWnDEcNbea3veowN9RnVWXGrbzoX8x';
  const requests = stubFetch({
    getdelegatedresourceaccountindexv2: () => ({ account: A, toAccounts: [B, C] }),
    '/wallet/getdelegatedresourcev2': (body) => {
      // The node only answers for a specific from → to pair
      if (!body.toAddress) return {};
      return body.toAddress === B
        ? { delegatedResource: [{ from: A, to: B, frozen_balance_for_energy: 1_000_000 }] }
        : { delegatedResource: [{ from: A, to: C, frozen_balance_for_bandwidth: 2_000_000 }] };
    },
  });
  const capability = capabilityWith();

  const all = await capability.resource({ action: 'query' });
  assert.deepEqual(all.delegations.map((d) => d.to), [B, C]);
  assert.ok(requests.filter((r) => r.url.endsWith('/wallet/getdelegatedresourcev2')).every((r) => r.body.fromAddress === A && r.body.toAddress));

  const energy = await capability.resource({ action: 'query', resource: 'ENERGY' });
  assert.deepEqual(energy.delegations.map((d) => d.to), [B]);
});

test('resource query with no receivers returns an empty list', async () => {
  stubFetch({ getdelegatedresourceaccountindexv2: () => ({ account: A }) });
  assert.deepEqual((await capabilityWith().resource({ action: 'query' })).delegations, []);
});

test('signing multisig transactions is not supported', async () => {
  await assert.rejects(
    capabilityWith().signMultisigTx({ transaction: { txID: TX_ID } }),
    /^Error: Multisig signing is not supported yet\.$/,
  );
});

// ── Broadcast outcome ───────────────────────────────────

/**
 * Send 1 TRX with the broadcast and lookup endpoints answered by `scenario`.
 * `foundAt` is the lookup attempt on which the transaction shows up on-chain.
 */
async function sendWith({ broadcast, lookup, foundAt = Infinity }) {
  let lookups = 0;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({
      txID: TX_ID,
      raw_data: { expiration: 1900000000000, contract: [] },
    }),
    '/wallet/broadcasttransaction': () => {
      if (broadcast === 'unreachable') throw new Error('fetch failed');
      return broadcast;
    },
    '/wallet/gettransactionbyid': () => {
      lookups++;
      if (lookup === 'unreachable') throw new Error('fetch failed');
      return lookups >= foundAt ? { txID: TX_ID } : {};
    },
  });
  const outcome = await capabilityWith(wallet)
    .send({ to: B, amount: '1' })
    .then((result) => ({ result }), (error) => ({ error: error.message }));
  return { ...outcome, lookups };
}

test('an accepted broadcast is reported as success without extra lookups', async () => {
  const { result, lookups } = await sendWith({ broadcast: { result: true, txid: TX_ID } });
  assert.equal(result.success, true);
  assert.equal(result.tx_id, TX_ID);
  assert.equal(lookups, 0);
});

test('a failed broadcast request is reported as success when the transaction landed anyway', async () => {
  const { result, lookups } = await sendWith({ broadcast: 'unreachable', foundAt: 2 });
  assert.equal(result.success, true);
  assert.equal(result.tx_id, TX_ID);
  assert.equal(lookups, 2);
});

test('a failed broadcast request with no trace on-chain is reported as unknown, with the txID', async () => {
  const { error, lookups } = await sendWith({ broadcast: 'unreachable' });
  assert.match(error, /outcome is unknown/);
  assert.match(error, new RegExp(TX_ID));
  assert.match(error, /stays valid until 2030-03-17T17:46:40\.000Z/);
  assert.match(error, /before retrying, to avoid sending twice/);
  assert.equal(lookups, 3);
});

test('a failed broadcast request is still reported as unknown when the node cannot be queried', async () => {
  const { error } = await sendWith({ broadcast: 'unreachable', lookup: 'unreachable' });
  assert.match(error, /outcome is unknown/);
  assert.match(error, new RegExp(TX_ID));
});

test('a duplicate-transaction rejection is success once the transaction is on-chain', async () => {
  const { result } = await sendWith({
    broadcast: { code: 'DUP_TRANSACTION_ERROR', message: Buffer.from('Dup transaction.').toString('hex') },
    foundAt: 2,
  });
  assert.equal(result.success, true);
});

test('a duplicate-transaction rejection that never lands is reported as unknown, not as "not broadcast"', async () => {
  const { error, lookups } = await sendWith({
    broadcast: { code: 'DUP_TRANSACTION_ERROR', message: Buffer.from('Dup transaction.').toString('hex') },
  });
  assert.match(error, /outcome is unknown \(the node already holds it\)/);
  assert.match(error, /before retrying, to avoid sending twice/);
  assert.doesNotMatch(error, /was not broadcast/);
  assert.equal(lookups, 3);
});

test('a rejection by the node is reported with its reason and the txID after a single lookup', async () => {
  const { error, lookups } = await sendWith({
    broadcast: { code: 'SIGERROR', message: Buffer.from('Validate signature error').toString('hex') },
  });
  assert.equal(error, `Validate signature error (transaction ${TX_ID} was not broadcast)`);
  assert.equal(lookups, 1);
});

test('a refusal the node also gives after taking the transaction in is an unknown outcome, not "not broadcast"', async () => {
  // java-tron answers NOT_ENOUGH_EFFECTIVE_CONNECTION (and OTHER_ERROR) also once the transaction is in its pending pool
  for (const code of ['NOT_ENOUGH_EFFECTIVE_CONNECTION', 'OTHER_ERROR']) {
    const refusal = { code, message: Buffer.from('P2P broadcast failed.').toString('hex') };
    const lost = await sendWith({ broadcast: refusal });
    assert.match(lost.error, new RegExp(`^The outcome is unknown \\(the node answered ${code} \\(P2P broadcast failed\\.\\), which it also does after taking the transaction in\\): transaction ${TX_ID}`), code);
    assert.ok(lost.lookups > 1, code);
    // it landed all the same
    const landed = await sendWith({ broadcast: refusal, foundAt: 2 });
    assert.equal(landed.result.success, true, code);
  }
  // and the next call is held up until it settles: no second signature meanwhile
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { expiration: 1900000000000, contract: [] } }),
    '/wallet/broadcasttransaction': () => ({ code: 'NOT_ENOUGH_EFFECTIVE_CONNECTION', message: Buffer.from('P2P broadcast failed.').toString('hex') }),
    '/wallet/gettransactionbyid': () => ({}),
    '/wallet/gettransactioninfobyid': () => ({}),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), (error) => error instanceof OutcomeUnknownError);
  await assert.rejects(cap.send({ to: B, amount: '1' }), new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`));
  assert.equal(wallet.signed.length, 1);
});

// ── Contract execution result ───────────────────────────

/** The Transfer event a token emits when it moves tokens, as gettransactioninfobyid lists it. */
const transferLog = (token, from, to, amount = 1n) => ({
  address: addressToHex(token).slice(2),
  topics: [
    'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
    addressToHex(from).slice(2).padStart(64, '0'),
    addressToHex(to).slice(2).padStart(64, '0'),
  ],
  data: amount.toString(16).padStart(64, '0'),
});

/** allowance() of a token that takes an approval: nothing on the first read, ample after. */
function allowanceOnceApproved() {
  let reads = 0;
  return () => ({ constant_result: [(++reads > 1 ? 'f' : '0').repeat(64)] });
}

/** Send 1 TRC20 unit; the node answers gettransactioninfobyid with `info` from the `foundAt`-th lookup. */
async function sendTrc20With(info, foundAt = 1, amount = '1') {
  let lookups = 0;
  stubFetch({
    '/wallet/triggersmartcontract': () => ({
      result: { result: true },
      transaction: {
        txID: TX_ID,
        raw_data: { contract: [] },
      },
    }),
    '/wallet/broadcasttransaction': () => ({ result: true, txid: TX_ID }),
    '/wallet/gettransactioninfobyid': () => (++lookups >= foundAt ? info : {}),
  });
  const outcome = await capabilityWith()
    .send({ to: B, amount, token_type: 'TRC20', contract_address: TOKEN })
    .then((result) => ({ result }), (error) => ({ error: error.message }));
  return { ...outcome, lookups };
}

test('a contract call is reported as success only once it executed', async () => {
  const { result, lookups } = await sendTrc20With({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] }, 2);
  assert.equal(result.success, true);
  assert.doesNotMatch(result.message, /not known yet/);
  assert.equal(lookups, 2);
});

test('a token transfer whose receipt records no tokens moving is reported as open: neither sent, nor failed', async () => {
  // USDT answers a successful transfer with "false", so the answer tells nothing: the Transfer event does
  const succeeded = { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, contractResult: ['0'.repeat(64)] };
  for (const log of [
    undefined, // the token refused without failing the call
    [transferLog(TOKEN, A, B, 0n)], // moved nothing
    [transferLog(TOKEN, A, TOKEN)], // moved them elsewhere
    [transferLog(TRX_PLACEHOLDER, A, B)], // another contract's event
  ]) {
    // (the node's record of the transfer may come a moment later: a failure would be paid again,
    // a success let a batch go on to its next payment)
    const { error } = await sendTrc20With({ ...succeeded, log });
    assert.match(error, new RegExp(`^The outcome is unknown \\(its receipt records no transfer to ${B}: .*\\): transaction ${TX_ID} is in a block`));
  }
  const { result } = await sendTrc20With({ ...succeeded, log: [transferLog(TRX_PLACEHOLDER, A, B), transferLog(TOKEN, A, B)] });
  assert.equal(result.success, true);
});

test('a token that keeps a fee: the result says what the recipient received', async () => {
  const fee = transferLog(TOKEN, A, TOKEN, 5n);
  const { result } = await sendTrc20With({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B, 95n), fee] }, 1, '100');
  const received = '; its receipt records 95 received so far (check it by txID with chain_get_tx)';
  const notFinal = '. Its block is not final yet (about a minute): should its outcome change, a later transaction tells it, and so does chain_get_tx';
  assert.equal(result.message, `Sent 100 TRC20(${TOKEN}) to ${B}, from account ${A}${received}${notFinal}`);
  // …also when the fee is taken from the recipient after the whole amount arrived
  const after = await sendTrc20With({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B, 100n), transferLog(TOKEN, B, TOKEN, 5n)] }, 1, '100');
  assert.equal(after.result.message, `Sent 100 TRC20(${TOKEN}) to ${B}, from account ${A}${received}${notFinal}`);
  const whole = await sendTrc20With({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B, 100n)] }, 1, '100');
  assert.equal(whole.result.message, `Sent 100 TRC20(${TOKEN}) to ${B}, from account ${A}${notFinal}`);
});

test('a token transfer whose result comes late is judged by its Transfer event too', async () => {
  for (const [log, expected] of [
    [[], new RegExp(`^Error: Transaction ${TX_ID}, sent earlier without a known outcome, is now on-chain in block 7, but its receipt records no transfer to ${B}: the token did not move it`)],
    [[transferLog(TOKEN, A, B)], /already happened — do not send it again/],
    // a token that kept a fee: what arrived is said, as when the result comes at once
    [[transferLog(TOKEN, A, B, 95n)], /on-chain in block 7 \(the recipient received 95\)\. This transaction was not started/],
  ]) {
    let landed = false;
    let finalAt = Infinity;
    let finalAsked = 0;
    const final = () => finalAsked >= finalAt;
    const giveUp = new AbortController();
    stubFetch({
      '/wallet/triggersmartcontract': () => ({
        result: { result: true },
        transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } },
      }),
      '/wallet/broadcasttransaction': () => { throw new Error('socket hang up'); },
      '/wallet/gettransactionbyid': () => ({}),
      // (the record of a node that has not completed it yet: no events)
      '/wallet/gettransactioninfobyid': () => {
        if (landed) giveUp.abort();
        return landed ? { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: final() ? log : [] } : {};
      },
      '/walletsolidity/gettransactioninfobyid': () => (++finalAsked >= finalAt ? { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log } : {}),
      '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
    });
    const cap = capabilityWith();
    const send = () => cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
    await assert.rejects(send(), /The outcome is unknown/);
    landed = true;
    // In a block not final yet: waited for, whatever the live record tells — refused if the client gives up meanwhile
    await assert.rejects(runWithRequestSignal(giveUp.signal, send), new RegExp(`^Error: Transaction ${TX_ID}, sent earlier without a known outcome, is in block 7, which is not final yet`));
    // …and told once final
    finalAt = finalAsked + 2;
    await assert.rejects(send(), expected);
    assert.equal(finalAsked, finalAt);
  }
});

test('a reverted contract call is reported as a failure with its reason and fee', async () => {
  const reason = Buffer.from('transfer amount exceeds balance').toString('hex');
  const revert = '08c379a0' + '20'.padStart(64, '0') + (reason.length / 2).toString(16).padStart(64, '0') + reason.padEnd(64, '0');
  const { error } = await sendTrc20With({
    id: TX_ID, blockNumber: 7, fee: 1_500_000, result: 'FAILED',
    receipt: { result: 'REVERT' }, contractResult: [revert],
  });
  assert.equal(
    error,
    `Transaction ${TX_ID} was included in block 7 but its contract call failed (REVERT: transfer amount exceeds balance); ` +
      'the call was reverted and only the fee (1.5 TRX) was charged. That block is not final yet, so this may still change: do not send it again yet. ' +
      'The next transaction checks it first, once it is final (about a minute after it landed), and tells its outcome if it changed; chain_get_tx tells it too.',
  );
});

test('a contract call that ran out of energy is reported as a failure', async () => {
  const { error } = await sendTrc20With({ id: TX_ID, blockNumber: 7, receipt: { result: 'OUT_OF_ENERGY' } });
  assert.match(error, /contract call failed \(OUT_OF_ENERGY\)/);
});

test('a contract call without a result yet is reported as broadcast, with the txID to check', async () => {
  const { result, lookups } = await sendTrc20With({ id: TX_ID }, Infinity);
  assert.equal(result.success, true);
  assert.match(result.message, new RegExp(`execution result not known yet — check transaction ${TX_ID}`));
  assert.equal(lookups, 10);
  // readable by a program, not only in the message; and not "Sent": nothing is known to be received
  assert.equal(result.status, 'pending');
  assert.match(result.message, /^Broadcast a transfer of /);
  assert.doesNotMatch(result.message, /^Sent /);
});

// ── Node network ────────────────────────────────────────

test('signing is refused when TL_TRONGRID_URL serves a different network than configured', async () => {
  const wallet = fakeWallet();
  stubFetch({
    getblockbynum: () => ({ blockID: MAINNET_GENESIS }),
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [] } }),
  });
  await assert.rejects(
    capabilityWith(wallet).send({ to: B, amount: '1' }),
    /TL_TRONGRID_URL serves mainnet, but this server is configured for nile and TronLink signs on that network\. Refusing to sign/,
  );
  assert.equal(wallet.signed.length, 0);
});

test('signing is refused when the node serves an unknown network', async () => {
  const wallet = fakeWallet();
  stubFetch({
    getblockbynum: () => ({ blockID: 'ff'.repeat(32) }),
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [] } }),
  });
  await assert.rejects(capabilityWith(wallet).send({ to: B, amount: '1' }), /serves an unknown network/);
  assert.equal(wallet.signed.length, 0);
});

test('a genesis block the node did not answer properly is a failed lookup, not a wrong configuration', async () => {
  const wallet = fakeWallet();
  stubFetch({
    getblockbynum: () => ({}),
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [] } }),
  });
  await assert.rejects(capabilityWith(wallet).send({ to: B, amount: '1' }), /Could not read the genesis block.*nothing was signed\. Try again/);
  assert.equal(wallet.signed.length, 0);
});

test('the node network is checked for each transaction: an address made to serve another chain meanwhile is refused', async () => {
  let lookups = 0;
  let genesis = NILE_GENESIS;
  stubFetch({
    getblockbynum: () => {
      if (++lookups === 1) throw new Error('node unreachable');
      return { blockID: genesis };
    },
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [] } }),
    '/wallet/broadcasttransaction': () => ({ result: true, txid: TX_ID }),
  });
  const wallet = fakeWallet();
  const capability = capabilityWith(wallet);
  await assert.rejects(capability.send({ to: B, amount: '1' }), /node unreachable/);
  await capability.send({ to: B, amount: '1' });
  await capability.send({ to: B, amount: '1' });
  assert.equal(lookups, 3);
  genesis = MAINNET_GENESIS;
  await assert.rejects(capability.send({ to: B, amount: '1' }), /serves mainnet, but this server is configured for nile/);
  await assert.rejects(capability.createMultisigTx({ to: B, amount_sun: 1 }), /serves mainnet, but this server is configured for nile/);
  assert.equal(wallet.signed.length, 2);
});

test('swaps are refused on shasta, where SunSwap is not deployed', async () => {
  stubFetch({});
  const capability = new TronLinkOnChainCapability({ wallet: fakeWallet(), tronGridUrl: 'https://api.shasta.trongrid.io', network: 'tron:shasta' });
  await assert.rejects(capability.swap(swapParams(undefined)), /Swaps are not available on shasta/);
  await assert.rejects(capability.swapV3(swapParams(undefined)), /Swaps are not available on shasta/);
});

test('a plain-text node error is reported as is, not hex-decoded into garbage', async () => {
  stubFetch({
    '/wallet/triggersmartcontract': () => ({ result: { code: 'OTHER_ERROR', message: 'class java.lang.IllegalArgumentException : bad input' } }),
  });
  await assert.rejects(
    capabilityWith().send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN }),
    /^Error: class java\.lang\.IllegalArgumentException : bad input$/,
  );
});

// ── Swap approval ───────────────────────────────────────

test('a swap that fails after its token approval says the approval is still in effect', async () => {
  const APPROVAL_ID = txIdOf('0a02cdcd');
  let signatures = 0;
  const wallet = fakeWallet({
    signTransaction: async (tx) => {
      signatures++;
      // The approval is confirmed, the swap itself is rejected in the wallet
      if (signatures === 2) throw new Error('Transaction was not signed: it was rejected in TronLink');
      return { ...tx, signature: ['sig'] };
    },
  });
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{
        amountIn: '1', amountInRaw: '1000000', amountOut: '1', amountOutRaw: '1000000',
        tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'], impact: '0',
      }],
    }),
    triggerconstantcontract: allowanceOnceApproved(),
    triggersmartcontract: (body) => ({
      transaction: {
        txID: body.function_selector.startsWith('approve') ? APPROVAL_ID : TX_ID,
        raw_data: { contract: [] },
      },
    }),
    broadcasttransaction: (body) => ({ result: true, txid: body.txID }),
  });

  await assert.rejects(
    capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000000' }),
    new RegExp(`rejected in TronLink\\. Before that, the token approval for this swap \\(tx ${APPROVAL_ID}\\) was confirmed in TronLink and is on-chain: its fee was paid, and it remains in effect \\(a later swap of that amount needs no new one\\) — the swap itself did not happen\\.`),
  );
  assert.equal(signatures, 2);
});

test('a swap is not sent while its token approval is still unconfirmed', async () => {
  let signatures = 0;
  const wallet = fakeWallet({
    signTransaction: async (tx) => {
      signatures++;
      return { ...tx, signature: ['sig'] };
    },
  });
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{
        amountIn: '1', amountInRaw: '1000000', amountOut: '1', amountOutRaw: '1000000',
        tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'], impact: '0',
      }],
    }),
    triggerconstantcontract: () => ({ constant_result: ['0'.repeat(64)] }),
    triggersmartcontract: () => ({
      transaction: { txID: TX_ID, raw_data: { contract: [] } },
    }),
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
    gettransactioninfobyid: () => ({}), // the approval never shows up
  });

  await assert.rejects(
    capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000000' }),
    new RegExp(`Token approval ${TX_ID} was broadcast but is not confirmed yet, so the swap was not sent`),
  );
  assert.equal(signatures, 1);
});

test('a swap approves only the amount it spends, not an unlimited allowance', async () => {
  const approvals = [];
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{
        amountIn: '1.5', amountInRaw: '1500000', amountOut: '1', amountOutRaw: '1000000',
        tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'], impact: '0',
      }],
    }),
    triggerconstantcontract: allowanceOnceApproved(),
    triggersmartcontract: (body) => {
      if (body.function_selector.startsWith('approve')) approvals.push(body.parameter);
      return { transaction: { txID: TX_ID, raw_data: { contract: [] } } };
    },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });

  await capabilityWith(fakeWallet()).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1500000' });

  assert.equal(approvals.length, 1);
  assert.equal(BigInt('0x' + approvals[0].slice(64)), 1500000n);
});

test('a swap is not sent when its confirmed approval left the allowance as it was', async () => {
  const APPROVAL_ID = txIdOf('0a02cdcd');
  const wallet = fakeWallet();
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: () => ({ constant_result: ['0'.repeat(64)] }), // the token takes the call and changes nothing
    triggersmartcontract: (body) => {
      assert.match(body.function_selector, /^approve/, 'the swap must not be built');
      return { transaction: { txID: APPROVAL_ID, raw_data: { contract: [] } } };
    },
    broadcasttransaction: () => ({ result: true, txid: APPROVAL_ID }),
    gettransactioninfobyid: () => ({ id: APPROVAL_ID, blockNumber: 7, receipt: { result: 'SUCCESS' } }),
  });

  await assert.rejects(
    capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000000' }),
    new RegExp(`^Error: Token approval ${APPROVAL_ID} was confirmed, but the allowance is still 0, below the 1000000 this swap needs: ` +
      'the token did not accept the approval\\. The swap was not sent\\.$'),
  );
  assert.equal(wallet.signed.length, 1);
});

// ── Swap routes and approval notes ──────────────────────

const NILE_WTRX = 'TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a';
const word = (hex, index) => BigInt('0x' + hex.slice(index * 64, (index + 1) * 64));
const hex20 = (address) => addressToHex(address).slice(2).padStart(64, '0');

test('a V2 swap is quoted from V2 pools only, with the TRX wrapping step left out of the path', async () => {
  const swaps = [];
  const requests = stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [
        // better quote, but not through V2 pools
        { amountOut: '9', amountOutRaw: '9000', tokens: [TRX_PLACEHOLDER, TOKEN], symbols: ['TRX', 'JST'], poolVersions: ['v1'] },
        { amountOut: '5', amountOutRaw: '5000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: ['TRX', 'WTRX', 'JST'], poolVersions: ['v2', 'v2'] },
      ],
    }),
    triggersmartcontract: (body) => {
      swaps.push(body);
      return { transaction: { txID: TX_ID, raw_data: { contract: [] } } };
    },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });

  await capabilityWith().swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '1000000' });

  const router = new URL(requests.find((r) => r.url.includes('routerUniversal')).url);
  assert.equal(router.searchParams.get('typeList'), 'SUNSWAP_V2,WTRX');
  const parameter = swaps[0].parameter;
  assert.equal(word(parameter, 0), 5000n - 25n); // 0.5% below the V2 quote
  assert.equal(word(parameter, 4), 2n); // path: WTRX → JST
  assert.equal(parameter.slice(5 * 64), hex20(NILE_WTRX) + hex20(TOKEN));
});

test('a V2 swap without a V2 route is refused before anything is signed', async () => {
  const wallet = fakeWallet();
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '9', amountOutRaw: '9000', tokens: [TRX_PLACEHOLDER, TOKEN], symbols: ['TRX', 'JST'], poolVersions: ['v1'] }],
    }),
  });

  await assert.rejects(
    capabilityWith(wallet).swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '1000000' }),
    /No SunSwap V2 route found .* try chain_swap_v3/,
  );
  assert.equal(wallet.signed.length, 0);
});

test('without a slippage, a swap uses the configured maximum when it is below the default', async () => {
  const swaps = [];
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '10000', tokens: [TRX_PLACEHOLDER, TOKEN], symbols: ['TRX', 'JST'], poolVersions: ['v2'] }],
    }),
    triggersmartcontract: (body) => {
      swaps.push(body);
      return { transaction: { txID: TX_ID, raw_data: { contract: [] } } };
    },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });

  await capabilityWith(fakeWallet(), { maxSlippagePercent: 0.1 })
    .swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '1000000' });

  assert.equal(word(swaps[0].parameter, 0), 10000n - 10n); // 0.1%, not the 0.5% default
});

/** A token → TRX swap that needs an approval first; `swapTrigger` / `swapBroadcast` answer for the swap itself. */
function stubSwapAfterApproval({ swapTrigger, swapBroadcast }) {
  const APPROVAL_ID = txIdOf('0a02cdcd');
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: allowanceOnceApproved(),
    triggersmartcontract: (body) => (body.function_selector.startsWith('approve')
      ? { transaction: { txID: APPROVAL_ID, raw_data: { contract: [] } } }
      : swapTrigger()),
    broadcasttransaction: (body) => (body.txID === APPROVAL_ID ? { result: true, txid: APPROVAL_ID } : swapBroadcast()),
    gettransactionbyid: () => ({}),
  });
  return APPROVAL_ID;
}

const sellToken = (cap) => cap.swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000000' });

test('a swap whose broadcast outcome is unknown does not claim it was not executed', async () => {
  const approvalId = stubSwapAfterApproval({
    swapTrigger: () => ({ transaction: { txID: TX_ID, raw_data: { contract: [] } } }),
    swapBroadcast: () => { throw new Error('socket hang up'); },
  });

  const error = await sellToken(capabilityWith()).catch((err) => err);
  assert.match(error.message, /The outcome is unknown/);
  assert.match(error.message, new RegExp(`the token approval for this swap \\(tx ${approvalId}\\) was confirmed in TronLink and is on-chain: its fee was paid, and the swap uses it up if it did happen — read the allowance before counting on it\\.$`));
  // (the swap may have spent the allowance: it is not said to remain)
  assert.doesNotMatch(error.message, /did not happen|remains in effect/);
  // still an unknown outcome, which the server does not report as "Failed to …"
  assert.ok(error instanceof OutcomeUnknownError);
});

test('an approval that fails or has an unknown outcome says it was the approval, and that the swap was not sent', async () => {
  for (const [approvalBroadcast, expected, unknown, receipt = {}] of [
    [() => { throw new Error('socket hang up'); }, /^Token approval: The outcome is unknown .* — the swap was not sent\.$/, true],
    [() => ({ result: false, code: 'SIGERROR', message: '' }), /^Token approval: .*was not broadcast\) — the swap was not sent\.$/, false],
    // failed in a block not final yet: said so, with what it would mean should it go through after all
    [() => ({ result: true, txid: TX_ID }), /^Token approval: .*contract call failed \(OUT_OF_ENERGY\).*That block is not final yet: should the approval go through after all, it allows this swap's amount only.* — the swap was not sent\.$/, false,
      { id: TX_ID, blockNumber: 7, receipt: { result: 'OUT_OF_ENERGY' } }],
  ]) {
    const wallet = fakeWallet();
    stubFetch({
      routerUniversal: () => ({
        code: 0,
        message: 'ok',
        data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
      }),
      triggerconstantcontract: () => ({ constant_result: ['0'.repeat(64)] }),
      triggersmartcontract: () => ({ transaction: { txID: TX_ID, raw_data: { contract: [] } } }),
      broadcasttransaction: approvalBroadcast,
      gettransactionbyid: () => ({}),
      gettransactioninfobyid: () => receipt,
    });
    const error = await sellToken(capabilityWith(wallet)).catch((err) => err);
    assert.match(error.message, expected);
    assert.equal(error instanceof OutcomeUnknownError, unknown);
    assert.equal(wallet.signed.length, 1);
  }
});

test('a swap retried after its approval had an unknown outcome waits for the approval, then goes ahead once it is on-chain', async () => {
  const APPROVAL_ID = txIdOf('0a02cdcd');
  let approvalLanded = false;
  let allowance = '0'.repeat(64);
  const wallet = fakeWallet();
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: () => ({ constant_result: [allowance] }),
    triggersmartcontract: (body) => ({
      transaction: { txID: body.function_selector.startsWith('approve') ? APPROVAL_ID : TX_ID, raw_data: { contract: [], expiration: 1000 } },
    }),
    broadcasttransaction: (body) => {
      if (body.txID === APPROVAL_ID) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: (body) => (body.value === TX_ID ? { id: TX_ID, blockNumber: 8, receipt: { result: 'SUCCESS' } } // the swap itself runs at once
      : approvalLanded && body.value === APPROVAL_ID ? { id: APPROVAL_ID, blockNumber: 7 } : {}),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
  });
  const cap = capabilityWith(wallet);

  await assert.rejects(sellToken(cap), /^Error: Token approval: The outcome is unknown/);
  // still open: the retry says it is the approval it waits for
  await assert.rejects(sellToken(cap), new RegExp(`^Error: Token approval ${APPROVAL_ID}, sent earlier for a swap, has no outcome yet`));
  // on-chain: not reported as a transaction a retry would repeat — the swap goes ahead with the allowance
  approvalLanded = true;
  allowance = 'f'.repeat(64);
  const result = await sellToken(cap);
  assert.equal(result.tx_id, TX_ID);
  assert.equal(wallet.signed.length, 2);
});

test('a swap retried after its approval landed but failed approves again, then goes ahead', async () => {
  const FAILED_APPROVAL = txIdOf('0a02cdcd');
  const NEW_APPROVAL = txIdOf('0a02efef');
  let approvals = 0;
  let failedLanded = false;
  let allowance = '0'.repeat(64);
  const wallet = fakeWallet();
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: () => ({ constant_result: [allowance] }),
    triggersmartcontract: (body) => {
      const isApproval = body.function_selector.startsWith('approve');
      const txID = isApproval ? (approvals++ === 0 ? FAILED_APPROVAL : NEW_APPROVAL) : TX_ID;
      return { transaction: { txID, raw_data: { contract: [], expiration: 1000 } } };
    },
    broadcasttransaction: (body) => {
      if (body.txID === FAILED_APPROVAL) throw new Error('socket hang up');
      if (body.txID === NEW_APPROVAL) allowance = 'f'.repeat(64);
      return { result: true, txid: body.txID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: (body) => {
      if (body.value === FAILED_APPROVAL) return failedLanded ? { id: FAILED_APPROVAL, blockNumber: 7, receipt: { result: 'OUT_OF_ENERGY' } } : {};
      if (body.value === NEW_APPROVAL) return { id: NEW_APPROVAL, blockNumber: 8, receipt: { result: 'SUCCESS' } };
      return { id: body.value, blockNumber: 9, receipt: { result: 'SUCCESS' } }; // the swap itself runs at once
    },
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
  });
  const cap = capabilityWith(wallet);

  await assert.rejects(sellToken(cap), /^Error: Token approval: The outcome is unknown/);
  failedLanded = true;
  // the failed approval is settled without a refusal; the swap approves again and goes ahead
  const result = await sellToken(cap);
  assert.equal(result.tx_id, TX_ID);
  assert.deepEqual(wallet.signed.map((tx) => tx.txID), [FAILED_APPROVAL, NEW_APPROVAL, TX_ID]);
});

test('an unknown outcome loses the "Failed to …" core handlers put in front of errors; real failures keep it', () => {
  assert.equal(
    withoutFailurePrefix('Failed to stake: The outcome is unknown (broadcast request failed): transaction ab is not on-chain yet'),
    'The outcome is unknown (broadcast request failed): transaction ab is not on-chain yet',
  );
  assert.equal(withoutFailurePrefix('Failed to manage resource: The outcome is unknown (x)'), 'The outcome is unknown (x)');
  assert.equal(withoutFailurePrefix('Failed to stake: Insufficient balance'), 'Failed to stake: Insufficient balance');
});

test('a swap that cannot be built after its approval says the approval remains in effect', async () => {
  const approvalId = stubSwapAfterApproval({
    swapTrigger: () => ({ result: { code: 'CONTRACT_VALIDATE_ERROR' } }),
    swapBroadcast: () => assert.fail('the swap must not be broadcast'),
  });

  await assert.rejects(
    sellToken(capabilityWith()),
    new RegExp(`^Error: swap failed\\. Before that, the token approval for this swap \\(tx ${approvalId}\\) was confirmed in TronLink and is on-chain: its fee was paid, and it remains in effect \\(a later swap of that amount needs no new one\\) — the swap itself did not happen\\.$`),
  );
});

test('a V3 swap is quoted from the pool of the requested fee tier', async () => {
  const route = (fee, out) => ({
    amountOut: out, amountOutRaw: out, tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN],
    symbols: ['TRX', 'WTRX', 'JST'], poolVersions: ['v2', 'v3'], poolFees: ['0', fee, '0'],
  });
  stubFetch({ routerUniversal: () => ({ code: 0, message: 'ok', data: [route('500', '9000'), route('3000', '5000')] }) });
  const estimate = (fee_tier) =>
    capabilityWith().swapV3({ action: 'estimate', from_token: 'TRX', to_token: TOKEN, amount: '1000000', fee_tier });

  assert.equal((await estimate(3000)).expected_out, '5000');
  assert.equal((await estimate(500)).expected_out, '9000');
  await assert.rejects(estimate(10000), /No SunSwap V3 pool with fee tier 10000/);
});

test('a TRX swap checks the balance in SUN: 1 TRX goes through with 97.8 TRX, 2 TRX is refused with 1.5', async () => {
  const swapWith = async (balance, amount) => {
    const wallet = fakeWallet();
    stubFetch({
      '/wallet/getaccount': () => ({ balance }),
      routerUniversal: () => ({
        code: 0,
        message: 'ok',
        data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TRX_PLACEHOLDER, TOKEN], symbols: ['TRX', 'JST'], poolVersions: ['v2'] }],
      }),
      triggersmartcontract: () => ({ transaction: { txID: TX_ID, raw_data: { contract: [] } } }),
      broadcasttransaction: () => ({ result: true, txid: TX_ID }),
    });
    await capabilityWith(wallet).swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount });
    return wallet.signed.length;
  };

  assert.equal(await swapWith(97_798_338, '1000000'), 1);
  await assert.rejects(swapWith(1_500_000, '2000000'), /Insufficient balance: have 1500000, need 2000000 \(smallest unit of TRX, i\.e\. SUN\)/);
});

// ── Token listing and balance checks ────────────────────

const abiString = (text) =>
  (32n).toString(16).padStart(64, '0') +
  BigInt(text.length).toString(16).padStart(64, '0') +
  Buffer.from(text).toString('hex').padEnd(64, '0');

test('token metadata is read one token at a time, and decimals that cannot be read are null, not 0', async () => {
  const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
  let inFlight = 0;
  let peak = 0;
  stubFetch({
    '/v1/accounts/': (_, url) => ({ data: [{ address: accountIn(url), trc20: [{ [TOKEN]: '1000' }, { [USDT]: '3359598' }] }] }),
    triggerconstantcontract: async (body) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      // USDT's calls are rate-limited
      if (body.contract_address === USDT) throw new Error('429 request rate exceeded');
      if (body.function_selector === 'decimals()') return { constant_result: [(18).toString(16).padStart(64, '0')] };
      return { constant_result: [abiString('JST')] };
    },
  });

  const tokens = await capabilityWith().getTokens(B);

  assert.ok(peak <= 3, `at most one token's 3 calls at a time (peak ${peak})`);
  const [jst, usdt] = tokens.trc20;
  assert.equal(jst.decimals, 18);
  assert.equal(jst.symbol, 'JST');
  assert.equal(jst.metadata_unavailable, undefined);
  assert.equal(usdt.decimals, null);
  assert.equal(usdt.metadata_unavailable, true);
  assert.match(tokens.note, /decimals of 1 token\(s\) could not be read/);
});

test('a TRC20 send checks that one token balance — without listing every token — and is refused before signing', async () => {
  const wallet = fakeWallet();
  const requests = stubFetch({
    balanceOf: () => ({ constant_result: [(999n).toString(16).padStart(64, '0')] }),
  });

  await assert.rejects(
    capabilityWith(wallet).send({ to: B, amount: '1000', token_type: 'TRC20', contract_address: TOKEN }),
    new RegExp(`Insufficient balance: have 999, need 1000 \\(smallest unit of ${TOKEN}\\)`),
  );
  assert.equal(wallet.signed.length, 0);
  assert.ok(!requests.some((r) => r.url.includes('/v1/accounts/')), 'no token listing');
});

test('two swaps at once run one after the other, so neither uses up the allowance the other approved', async () => {
  let allowance = 0n;
  let calls = 0;
  const signed = [];
  const wallet = fakeWallet({
    signTransaction: async (tx) => {
      signed.push(tx.raw_data.kind);
      await new Promise((resolve) => setTimeout(resolve, 10)); // the user confirming
      return { ...tx, signature: ['sig'] };
    },
  });
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: () => ({ constant_result: [allowance.toString(16).padStart(64, '0')] }),
    triggersmartcontract: (body) => {
      const kind = body.function_selector.startsWith('approve') ? 'approve' : 'swap';
      // approve(spender, amount); swapExactTokensForETH(amountIn, ...)
      const amount = BigInt('0x' + (kind === 'approve' ? body.parameter.slice(64, 128) : body.parameter.slice(0, 64)));
      const txID = txIdOf('0a02' + (++calls).toString(16).padStart(4, '0'));
      return { transaction: { txID, raw_data: { contract: [], kind, amount: String(amount) } } };
    },
    broadcasttransaction: (tx) => {
      // approve sets the allowance; the swap spends its amount
      if (tx.raw_data.kind === 'approve') allowance = BigInt(tx.raw_data.amount);
      else allowance -= BigInt(tx.raw_data.amount);
      return { result: true, txid: tx.txID };
    },
  });

  const cap = capabilityWith(wallet);
  const sell = (amount) => cap.swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount });
  await Promise.all([sell('1000'), sell('700')]);

  assert.deepEqual(signed, ['approve', 'swap', 'approve', 'swap']);
  assert.equal(allowance, 0n);
});

test('a reverted allowance() or decimals() is not read as a value', async () => {
  const REVERT = { result: { result: true, message: 'REVERT opcode executed' }, constant_result: ['08c379a0' + '0'.repeat(56)], transaction: { ret: [{ ret: 'FAILED' }] } };
  const wallet = fakeWallet();
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: () => REVERT,
    '/v1/accounts/': (_, url) => ({ data: [{ address: accountIn(url), trc20: [{ [TOKEN]: '1000' }] }] }),
  });

  await assert.rejects(
    capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000' }),
    /Could not read the allowance/,
  );
  assert.equal(wallet.signed.length, 0, 'the approval must not be skipped and the swap signed');

  const tokens = await capabilityWith(wallet).getTokens(B);
  assert.equal(tokens.trc20[0].decimals, null);
});

test('the least a swap accepts is never below the tolerance asked for: 0.015 % of 1,000,000 leaves 999,850', async () => {
  const calls = [];
  const quote = (v3) => ({ code: 0, message: 'ok', data: [{
    amountOut: '1', amountOutRaw: quoted, tokens: v3 ? [TRX_PLACEHOLDER, NILE_WTRX, TOKEN] : [TRX_PLACEHOLDER, TOKEN], symbols: [],
    poolVersions: v3 ? ['v2', 'v3'] : ['v2'], poolFees: v3 ? ['0', '3000', '0'] : ['0', '0'],
  }] });
  let v3 = false;
  let quoted = '1000000';
  stubFetch({
    routerUniversal: () => quote(v3),
    triggersmartcontract: (body) => { calls.push(body); return { transaction: { txID: TX_ID, raw_data: { contract: [] } } }; },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });
  const cap = capabilityWith();
  await cap.swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '5000000', slippage: 0.015 });
  assert.equal(word(calls[0].parameter, 0), 999_850n); // swapExactETHForTokens(amountOutMin, …)
  // a finer tolerance is cut down to what can be kept, never rounded up past what was asked
  quoted = '1000000000000';
  await cap.swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '5000000', slippage: 0.0150006 });
  assert.equal(word(calls.pop().parameter, 0), 999_850_000_000n);
  // …nor one just under a step, taken for the step above it: 0.0149999999999 % of 100,000,000 takes off 14,999
  quoted = '100000000';
  await cap.swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '5000000', slippage: 0.0149999999999 });
  assert.equal(word(calls.pop().parameter, 0), 99_985_001n);
  await cap.swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '5000000', slippage: 1 });
  assert.equal(word(calls.pop().parameter, 0), 99_000_000n);
  quoted = '1000000';
  v3 = true;
  await cap.swapV3({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '5000000', slippage: 0.015 });
  const p = calls[1].parameter;
  const first = 128 + Number(word(p, 2)) * 2;
  assert.equal(BigInt('0x' + p.slice(first + 72 + 6 * 64, first + 72 + 7 * 64)), 999_850n); // exactInputSingle(…, amountOutMinimum, …)
});

test('a quote of nothing, or without its output, is no estimate', async () => {
  for (const amountOutRaw of ['0', undefined, '', 'abc']) {
    for (const v3 of [false, true]) {
      stubFetch({ routerUniversal: () => ({ code: 0, message: 'ok', data: [{
        amountOut: '0', amountOutRaw, tokens: v3 ? [TRX_PLACEHOLDER, NILE_WTRX, TOKEN] : [TRX_PLACEHOLDER, TOKEN], symbols: [],
        poolVersions: v3 ? ['v2', 'v3'] : ['v2'], poolFees: v3 ? ['0', '3000', '0'] : ['0', '0'],
      }] }) });
      const estimate = { action: 'estimate', from_token: 'TRX', to_token: TOKEN, amount: '1000000' };
      await assert.rejects(v3 ? capabilityWith().swapV3(estimate) : capabilityWith().swap(estimate), /quotes no usable output/, `${amountOutRaw} v3=${v3}`);
    }
  }
});

test('a V3 pool the quote service does not quote is looked up, and its swap quoted by simulating it before anything is signed', async () => {
  const calls = [];
  const wallet = fakeWallet();
  // the service quotes its best routes: the pool of fee tier 500, not the one of 3000
  const routes = {
    routerUniversal: () => ({ code: 0, message: 'ok', data: [{
      amountOut: '1', amountOutRaw: '303861', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: [], poolVersions: ['v2', 'v3'], poolFees: ['0', '500', '0'],
    }] }),
    triggersmartcontract: (body) => { calls.push(body); return { transaction: { txID: TX_ID, raw_data: { contract: [] } } }; },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  };
  const swap = (action, extra = {}) => capabilityWith(wallet).swapV3({ action, from_token: 'TRX', to_token: TOKEN, amount: '1000000', ...extra });
  const minimum = () => { const p = calls.at(-1).parameter; const first = 128 + Number(word(p, 2)) * 2; return BigInt('0x' + p.slice(first + 72 + 6 * 64, first + 72 + 7 * 64)); };
  // no such pool: said so
  stubFetch(routes);
  await assert.rejects(swap('estimate'), /No SunSwap V3 pool with fee tier 3000 found/);
  await assert.rejects(swap('execute'), /No SunSwap V3 pool with fee tier 3000 found/);
  // the pool exists: no estimate for it, said as that — and the swap goes, quoted by its simulation
  stubFetch({ ...routes, v3Pool: () => addressToHex(B), simulated: () => ({ out: 303_096n }) });
  await assert.rejects(swap('estimate'), new RegExp(`pool with fee tier 3000 .* exists \\(${B}\\), but the quote service only quotes its best routes`));
  const done = await swap('execute', { slippage: 1 });
  assert.equal(done.expected_out, '303096');
  assert.equal(minimum(), 300_066n); // 303096 less 1 % (3030.96, rounded down)
  assert.match(done.message, /fee tier 3000 \(quoted by simulating the swap\)/);
  assert.equal(wallet.signed.length, 1);
  // a quoted pool: the quote stands, and the simulation checks it — a swap that would deliver less than accepted is not signed
  stubFetch({ ...routes, simulated: () => ({ out: 300_000n }) });
  await assert.rejects(swap('execute', { fee_tier: 500 }), /would deliver 300000 as things are, less than the least accepted \(302342: 303861 quoted, 0\.5% slippage\).*The swap was not signed/);
  stubFetch({ ...routes, simulated: () => ({ out: 303_000n }) });
  assert.equal((await swap('execute', { fee_tier: 500 })).expected_out, '303861');
  assert.equal(minimum(), 302_342n);
  // with a price limit the service's quote (of the whole amount, without limit) is not the swap's: the simulation is
  stubFetch({ ...routes, simulated: () => ({ out: 120_000n }) });
  assert.match((await swap('estimate', { fee_tier: 500, sqrt_price_limit: '5' })).message, /This estimate is without the price limit/);
  assert.equal((await swap('execute', { fee_tier: 500, sqrt_price_limit: '5' })).expected_out, '120000');
  assert.equal(minimum(), 119_400n);
  // a swap that would fail is not signed: a price limit that cannot be met, a call that reverts without a reason, no answer
  const signed = wallet.signed.length;
  const spl = '08c379a0' + (32).toString(16).padStart(64, '0') + (3).toString(16).padStart(64, '0') + Buffer.from('SPL').toString('hex').padEnd(64, '0');
  for (const [response, told] of [
    [{ constant_result: [spl], transaction: { ret: [{ ret: 'FAILED' }] }, result: { result: true, message: Buffer.from('REVERT opcode executed').toString('hex') } }, /would fail as things are \(SPL: the price limit \(sqrt_price_limit\) cannot be met\): the swap was not signed/],
    [{ constant_result: [''], transaction: { ret: [{ ret: 'FAILED' }] }, result: { result: true, message: Buffer.from('REVERT opcode executed').toString('hex') } }, /would fail as things are \(REVERT opcode executed\): the swap was not signed/],
    [{ result: {} }, /would fail as things are \(no reason given\): the swap was not signed/],
  ]) {
    stubFetch({ ...routes, simulated: () => ({ response }) });
    await assert.rejects(swap('execute', { fee_tier: 500, sqrt_price_limit: '1' }), told);
  }
  stubFetch({ ...routes, simulated: () => ({ out: 0n }) });
  await assert.rejects(swap('execute', { fee_tier: 500 }), /would deliver nothing as things are: the swap was not signed/);
  assert.equal(wallet.signed.length, signed);
});

test('a request the node turns down for its rate limit is asked again after the suspension, not failed at once', async () => {
  let asked = 0;
  globalThis.fetch = async () => (++asked < 3
    ? { ok: false, status: 429, statusText: 'Too Many Requests', text: async () => '{"Error":"request credit rate exceeded, and the query server is suspended for 0 s."}' }
    : json({ address: A, balance: 7_000_000 }));
  const account = await capabilityWith().getAccount(A);
  assert.equal(account.balance_sun, 7_000_000);
  assert.equal(asked >= 3, true);
  // …twice at most
  asked = -100;
  await assert.rejects(capabilityWith().getAccount(A), /TronGrid POST \/wallet\/getaccount.* → 429/);
});

test('an answer about another transaction, or a failed lookup, is not told as this transaction or as an empty account', async () => {
  const other = 'cd'.repeat(32);
  stubFetch({ gettransactionbyid: () => ({ txID: other, raw_data: { contract: [] } }), gettransactioninfobyid: () => ({}) });
  await assert.rejects(capabilityWith().getTransaction(TX_ID), new RegExp(`The node answered with another transaction \\(${other}\\) than the one asked for \\(${TX_ID}\\)`));
  stubFetch({ gettransactionbyid: () => ({}), gettransactioninfobyid: () => ({ id: other, blockNumber: 5 }) });
  await assert.rejects(capabilityWith().getTransaction(TX_ID), /The node answered with another transaction info/);
  // TronGrid's account API fails with HTTP 200 and "success: false"
  stubFetch({ '/v1/accounts/': () => ({ success: false, error: 'request rate exceeded' }) });
  await assert.rejects(capabilityWith().getTokens(A), /TronGrid GET \/v1\/accounts\/.* failed: request rate exceeded/);
  await assert.rejects(capabilityWith().getHistory({ address: A }), /TronGrid GET \/v1\/accounts\/.*\/transactions.* failed: request rate exceeded/);
});

test('a V3 swap from TRX refunds unspent TRX in the same transaction: multicall(exactInputSingle, refundETH)', async () => {
  const calls = [];
  const route = (from, to) => ({
    code: 0,
    message: 'ok',
    data: [{
      amountOut: '1', amountOutRaw: '1000', tokens: from === 'TRX' ? [TRX_PLACEHOLDER, NILE_WTRX, TOKEN] : [TOKEN, B],
      symbols: [], poolVersions: from === 'TRX' ? ['v2', 'v3'] : ['v3'], poolFees: from === 'TRX' ? ['0', '3000', '0'] : ['3000', '0'],
    }],
  });
  let next = route('TRX');
  stubFetch({
    routerUniversal: () => next,
    triggerconstantcontract: () => ({ constant_result: ['f'.repeat(64)] }), // ample allowance
    triggersmartcontract: (body) => {
      calls.push(body);
      return { transaction: { txID: TX_ID, raw_data: { contract: [] } } };
    },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });
  const cap = capabilityWith();

  await cap.swapV3({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '5000000', sqrt_price_limit: '123' });
  const [trxSwap] = calls;
  assert.equal(trxSwap.function_selector, 'multicall(bytes[])');
  assert.equal(trxSwap.call_value, 5_000_000);
  const p = trxSwap.parameter;
  assert.equal(word(p, 0), 32n); // offset of the array
  assert.equal(word(p, 1), 2n); // two calls
  // element offsets count from just after the length word (byte 64 of the parameter)
  const first = 128 + Number(word(p, 2)) * 2;
  const second = 128 + Number(word(p, 3)) * 2;
  assert.equal(Number(BigInt('0x' + p.slice(first, first + 64))), 4 + 8 * 32);
  assert.equal(p.slice(first + 64, first + 72), '414bf389'); // exactInputSingle
  assert.equal(BigInt('0x' + p.slice(first + 72 + 7 * 64, first + 72 + 8 * 64)), 123n); // the price limit is kept
  assert.equal(BigInt('0x' + p.slice(second, second + 64)), 4n);
  assert.equal(p.slice(second + 64, second + 72), '12210e8a'); // refundETH

  // A token input is pulled for exactly what is spent, so it needs no refund
  next = route(TOKEN);
  await cap.swapV3({ action: 'execute', from_token: TOKEN, to_token: B, amount: '5000000' });
  assert.match(calls[1].function_selector, /^exactInputSingle\(/);
  assert.equal(calls[1].call_value, 0);
});

test('a swap waits for an earlier transaction without an outcome: found on-chain, or past its expiration by chain time', async () => {
  let broadcastFails = true;
  let infoLookup = () => ({});
  let chainTime = 500;
  const wallet = fakeWallet();
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: () => ({ constant_result: ['f'.repeat(64)] }), // ample allowance
    triggersmartcontract: () => ({ transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => infoLookup(),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: chainTime } } }),
  });
  const cap = capabilityWith(wallet);
  const sell = () => cap.swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000' });

  await assert.rejects(sell(), /The outcome is unknown/);
  broadcastFails = false;

  // still valid and not found: refused, nothing signed
  await assert.rejects(sell(), new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`));
  // a failed lookup is not "not executed"
  infoLookup = () => { throw new Error('429'); };
  await assert.rejects(sell(), new RegExp(`Could not check transaction ${TX_ID}.*429`));
  assert.equal(wallet.signed.length, 1);

  // the chain is just past its expiration: a node a few blocks behind may not have it yet
  infoLookup = () => ({});
  chainTime = 61_000;
  await assert.rejects(sell(), new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`));
  // a minute past it without it: settled — the swap is sent anew (and runs at once)
  chainTime = 61_001;
  infoLookup = () => (wallet.signed.length >= 2 ? { id: TX_ID, blockNumber: 9, receipt: { result: 'SUCCESS' } } : {});
  await sell();
  assert.equal(wallet.signed.length, 2);
});

test('an earlier transaction found on-chain no longer holds up swaps', async () => {
  let broadcastFails = true;
  let landed = false;
  const wallet = fakeWallet();
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: () => ({ constant_result: ['f'.repeat(64)] }),
    triggersmartcontract: () => ({ transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => (landed ? { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' } } : {}),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
  });
  const cap = capabilityWith(wallet);
  const sell = () => cap.swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000' });

  await assert.rejects(sell(), /The outcome is unknown/);
  broadcastFails = false;
  landed = true;
  // the next call is refused once, saying the earlier one happened — a retry of it would repeat it
  await assert.rejects(sell(), new RegExp(`Transaction ${TX_ID}, sent earlier .* is now on-chain in block 7\\. .*already happened — do not send it again`));
  assert.equal(wallet.signed.length, 1);
  await sell();
  assert.equal(wallet.signed.length, 2);
});

test('an earlier transaction that landed but failed is reported as not having happened', async () => {
  let broadcastFails = true;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => (broadcastFails ? {} : { id: TX_ID, blockNumber: 7, receipt: { result: 'OUT_OF_ENERGY' } }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  await assert.rejects(cap.send({ to: B, amount: '1' }), /contract call failed, so it did not happen\. .*call again to send it/);
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('a request cancelled while you confirm is not broadcast', async () => {
  const controller = new AbortController();
  const wallet = fakeWallet({
    signTransaction: async (tx) => {
      controller.abort(); // the client gives up just as you confirm
      return { ...tx, signature: ['sig'] };
    },
  });
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => assert.fail('a cancelled request must not be broadcast'),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(
    runWithRequestSignal(controller.signal, () => cap.send({ to: B, amount: '1' })),
    /cancelled after you confirmed, so the transaction was not broadcast/,
  );
});

test('a transaction broadcast after its request was cancelled refuses the next call once', async () => {
  const controller = new AbortController();
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      controller.abort(); // the client times out while the broadcast is under way
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 7 }),
  });
  const cap = capabilityWith(wallet);
  // the client never sees this result…
  await runWithRequestSignal(controller.signal, () => cap.send({ to: B, amount: '1' }));
  // …so its retry is told the transfer already happened
  await assert.rejects(cap.send({ to: B, amount: '1' }), /is now on-chain in block 7\. .*already happened — do not send it again/);
  assert.equal(wallet.signed.length, 1);
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('value-moving calls run one at a time: a second one starts once the first has its outcome', async () => {
  let reachedBroadcast;
  const broadcasting = new Promise((resolve) => { reachedBroadcast = resolve; });
  let finishBroadcast;
  const held = new Promise((resolve) => { finishBroadcast = resolve; });
  let broadcasts = 0;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    freezebalancev2: () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: async () => {
      if (broadcasts++ === 0) {
        reachedBroadcast();
        await held;
      }
      return { result: true, txid: TX_ID };
    },
  });
  const cap = capabilityWith(wallet);
  const first = cap.send({ to: B, amount: '1' });
  await broadcasting;
  const second = cap.stake({ action: 'freeze', amount_trx: '1' });
  const cancelled = new AbortController();
  const third = runWithRequestSignal(cancelled.signal, () => cap.send({ to: B, amount: '1' }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // nothing else is built or shown for confirmation while the first is under way
  assert.equal(wallet.signed.length, 1);
  cancelled.abort();
  finishBroadcast();
  await first;
  await second;
  // a call cancelled while it waited is not started at all
  await assert.rejects(third, /cancelled while it waited for an earlier transaction to finish: nothing was sent/);
  assert.equal(wallet.signed.length, 2);
});

test('a transaction whose request is cancelled after it returned (a later step of run_steps) refuses the next call once', async () => {
  const controller = new AbortController();
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 7 }),
  });
  const cap = capabilityWith(wallet);
  await runWithRequestSignal(controller.signal, async () => {
    await cap.send({ to: B, amount: '1' });
    controller.abort(); // the client gives up during the next step: it never sees the first result
  });
  await assert.rejects(cap.send({ to: B, amount: '1' }), /is now on-chain in block 7\. .*already happened — do not send it again/);
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('a refusal whose own request is cancelled is given again to the next call', async () => {
  let broadcastFails = true;
  let landed = false;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => (landed ? { id: TX_ID, blockNumber: 7 } : {}),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  landed = true;
  const alreadyHappened = /is now on-chain in block 7\. .*already happened — do not send it again/;
  const controller = new AbortController();
  await assert.rejects(runWithRequestSignal(controller.signal, () => cap.send({ to: B, amount: '1' })), alreadyHappened);
  controller.abort(); // that refusal never reached the client
  await assert.rejects(cap.send({ to: B, amount: '1' }), alreadyHappened);
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('a refusal found while its request was already cancelled is given again to the next call', async () => {
  let broadcastFails = true;
  let landed = false;
  const controller = new AbortController();
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => {
      if (!landed) return {};
      controller.abort(); // the client gives up while the node is still answering
      return { id: TX_ID, blockNumber: 7 };
    },
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  landed = true;
  const alreadyHappened = /is now on-chain in block 7\. .*already happened — do not send it again/;
  await assert.rejects(runWithRequestSignal(controller.signal, () => cap.send({ to: B, amount: '1' })), alreadyHappened);
  await assert.rejects(cap.send({ to: B, amount: '1' }), alreadyHappened);
  assert.equal(wallet.signed.length, 1);
});

test('a node without /wallet/getblock still lets an unsettled transaction expire', async () => {
  let broadcastFails = true;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => ({}),
    '/wallet/getblock': () => ({}),
    '/wallet/getnowblock': () => ({ block_header: { raw_data: { timestamp: 61_001 } } }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('a swap cancelled after its approval went through does not approve again when retried', async () => {
  const APPROVAL_ID = txIdOf('0a02cdcd');
  let allowance = '0'.repeat(64);
  const controller = new AbortController();
  const wallet = fakeWallet({
    signTransaction: async (tx) => {
      wallet.signed.push(tx);
      if (tx.txID === TX_ID && wallet.signed.length === 2) controller.abort(); // the client gives up at the swap
      return { ...tx, signature: ['sig'] };
    },
  });
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
    }),
    triggerconstantcontract: () => ({ constant_result: [allowance] }),
    triggersmartcontract: (body) => ({
      transaction: { txID: body.function_selector.startsWith('approve') ? APPROVAL_ID : TX_ID, raw_data: { contract: [], expiration: 1000 } },
    }),
    broadcasttransaction: (body) => {
      if (body.txID === APPROVAL_ID) allowance = 'f'.repeat(64);
      return { result: true, txid: body.txID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: (body) => (body.value === APPROVAL_ID ? { id: APPROVAL_ID, blockNumber: 7, receipt: { result: 'SUCCESS' } } : {}),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(runWithRequestSignal(controller.signal, () => sellToken(cap)), /not broadcast/);
  // the approval the client never heard of is on-chain: the retry finds the allowance and swaps
  await sellToken(cap);
  assert.deepEqual(wallet.signed.map((tx) => tx.txID), [APPROVAL_ID, TX_ID, TX_ID]);
});

for (const [label, answer] of [['an empty object', {}], ['null', null], ['an unmarked failure', { result: false }]]) {
  test(`a broadcast answered with ${label} has an unknown outcome: the node may hold the transaction`, async () => {
    let answered = false;
    const wallet = fakeWallet();
    stubFetch({
      '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
      broadcasttransaction: () => {
        if (answered) return { result: true, txid: TX_ID };
        answered = true;
        return answer;
      },
      gettransactionbyid: () => ({}),
      gettransactioninfobyid: () => ({}),
      '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
    });
    const cap = capabilityWith(wallet);
    await assert.rejects(cap.send({ to: B, amount: '1' }), (err) => {
      assert.ok(err instanceof OutcomeUnknownError);
      assert.doesNotMatch(err.message, /was not broadcast/);
      return true;
    });
    // remembered: a retry is held up instead of sending it a second time
    await assert.rejects(cap.send({ to: B, amount: '1' }), new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`));
    assert.equal(wallet.signed.length, 1);
  });
}

test('an unsettled transaction past its expiration that the other lookup still finds is on-chain: told once, then the next goes ahead', async () => {
  let broadcastFails = true;
  let seenByNode = true;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    // the receipt lookup reaches a node that lags; the transaction lookup does not
    gettransactionbyid: () => (broadcastFails || !seenByNode ? {} : { txID: TX_ID }),
    gettransactioninfobyid: () => ({}),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 61_001 } } }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  // on-chain by the other lookup: told so once (a node that keeps no receipts would hold up every later transaction for good)
  await assert.rejects(cap.send({ to: B, amount: '1' }), new RegExp(`Transaction ${TX_ID}, sent earlier without a known outcome, is on-chain in a final block\\. .*it already happened — do not send it again`));
  assert.equal(wallet.signed.length, 1);
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('lookups the node answers with an error do not let an unsettled transaction expire', async () => {
  let broadcastFails = true;
  let nodeFails = true;
  const wallet = fakeWallet();
  // A node reports a failed query with HTTP 200 and an "Error" field
  const lookup = () => (nodeFails ? { Error: 'class java.lang.NullPointerException : null' } : {});
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: lookup,
    gettransactioninfobyid: lookup,
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 61_001 } } }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  await assert.rejects(
    cap.send({ to: B, amount: '1' }),
    new RegExp(`^Error: Could not check transaction ${TX_ID}, sent earlier without a known outcome, so this transaction was not started: .*NullPointerException`),
  );
  assert.equal(wallet.signed.length, 1);
  // answered, and not found past its expiration: it never happened
  nodeFails = false;
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('an account the node fails to look up is an error, not zero staked', async () => {
  stubFetch({ '/wallet/getaccount': () => ({ Error: 'class java.lang.NullPointerException : null' }) });
  await assert.rejects(capabilityWith().getStakingInfo(B), /getaccount failed: .*NullPointerException/);
});

test('token fields without token_type are refused instead of sending TRX', async () => {
  const requests = stubFetch({});
  const wallet = fakeWallet();
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1000000', contract_address: TOKEN }), /without token_type: nothing was sent.*"TRC20"/);
  await assert.rejects(cap.send({ to: B, amount: '5', token_id: '1000001' }), /without token_type: nothing was sent/);
  assert.equal(requests.length, 0);
  assert.equal(wallet.addressCalls, 0);
});

test('an empty address is refused instead of being read as "this wallet"', async () => {
  stubFetch({});
  const wallet = fakeWallet();
  const cap = capabilityWith(wallet);
  for (const query of [() => cap.getAccount(''), () => cap.getTokens(''), () => cap.getHistory({ address: '' }), () => cap.getStakingInfo('')]) {
    await assert.rejects(query(), /Invalid address: ""/);
  }
  assert.equal(wallet.addressCalls, 0);
});

test('the price impact, a fraction from the quote service, is reported in percent', async () => {
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TRX_PLACEHOLDER, TOKEN], symbols: ['TRX', 'JST'], poolVersions: ['v2'], impact: '-0.204679' }],
    }),
  });
  const quote = await capabilityWith().swap({ action: 'estimate', from_token: 'TRX', to_token: TOKEN, amount: '1000000' });
  assert.match(quote.message, /price impact: -20\.47%/);
});

test('a failing quote service is named, with advice to retry', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({}), text: async () => '' });
  await assert.rejects(
    capabilityWith().swap({ action: 'estimate', from_token: 'TRX', to_token: TOKEN, amount: '1000000' }),
    /The SunSwap quote service \(tnrouter\.endjgfsv\.link\) answered HTTP 502.*try again later/,
  );
});

test('a custom router or WTRX address that is no TRON address is refused when the server starts', () => {
  assert.throws(() => capabilityWith(fakeWallet(), { sunswapRouter: 'notanaddress' }), /Invalid TL_SUNSWAP_ROUTER/);
  assert.throws(() => capabilityWith(fakeWallet(), { wtrxAddress: '0x1234' }), /Invalid TL_WTRX_ADDRESS/);
});

test('a transfer started alongside one whose outcome is then unknown is refused before it is shown for confirmation', async () => {
  const FIRST = txIdOf('0a020001');
  const broadcasts = [];
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: FIRST, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: (body) => {
      broadcasts.push(body.txID);
      throw new Error('socket hang up');
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => ({}),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
  });
  const cap = capabilityWith(wallet);
  const first = cap.send({ to: B, amount: '1' });
  const second = cap.send({ to: B, amount: '2' });
  await assert.rejects(first, /The outcome is unknown/);
  await assert.rejects(second, new RegExp(`Transaction ${FIRST}, sent earlier, has no outcome yet`));
  assert.equal(wallet.signed.length, 1);
  assert.deepEqual(broadcasts, [FIRST]);
});

test('a transaction is not broadcast when an earlier one is put back as unsettled during its confirmation', async () => {
  const FIRST = txIdOf('0a020005');
  const SECOND = txIdOf('0a020006');
  let built = 0;
  const firstRequest = new AbortController();
  const broadcasts = [];
  const wallet = fakeWallet({
    signTransaction: async (tx) => {
      wallet.signed.push(tx);
      // while the second waits for its confirmation, the first call's client turns out to have given up
      if (tx.txID === SECOND) firstRequest.abort();
      return { ...tx, signature: ['sig'] };
    },
  });
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: built++ === 0 ? FIRST : SECOND, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: (body) => {
      broadcasts.push(body.txID);
      return { result: true, txid: body.txID };
    },
  });
  const cap = capabilityWith(wallet);
  await runWithRequestSignal(firstRequest.signal, () => cap.send({ to: B, amount: '1' }));
  await assert.rejects(cap.send({ to: B, amount: '2' }), new RegExp(`Transaction ${FIRST}, sent earlier, was left without a known outcome.*was not broadcast: nothing was sent`));
  assert.deepEqual(broadcasts, [FIRST]);
});

test('two transactions confirmed one after the other are both sent', async () => {
  const FIRST = txIdOf('0a020003');
  const SECOND = txIdOf('0a020004');
  let built = 0;
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: built++ === 0 ? FIRST : SECOND, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: (body) => ({ result: true, txid: body.txID }),
  });
  const cap = capabilityWith();
  const [one, two] = await Promise.all([cap.send({ to: B, amount: '1' }), cap.send({ to: B, amount: '2' })]);
  assert.deepEqual([one.tx_id, two.tx_id], [FIRST, SECOND]);
});

test('staking info reports the unstaked TRX that can be withdrawn now, which the account lookup does not carry', async () => {
  stubFetch({
    getcanwithdrawunfreezeamount: (body) => {
      assert.equal(body.owner_address, B);
      return { amount: 8_000_000 };
    },
    '/wallet/getaccount': () => ({ unfrozenV2: [{ unfreeze_amount: 8_000_000, unfreeze_expire_time: 1 }] }),
  });
  const info = await capabilityWith().getStakingInfo(B);
  assert.equal(info.can_withdraw_amount_sun, 8_000_000);
});

test('staking info judges unstaked TRX by the latest block\'s time, not this machine\'s clock: pending or withdrawable, never both nor neither', async () => {
  // The chain's "now" is the latest block's time; this machine's clock is a minute off it, either way
  const chainNow = Date.now() - 3_600_000;
  for (const skew of [-60_000, 60_000]) {
    const entries = [-90_000, -30_000, 0, 30_000, 90_000].map((offset, i) => ({ unfreeze_amount: 10 ** i, unfreeze_expire_time: chainNow + offset }));
    stubFetch({
      '/wallet/getblock': (body) => {
        assert.equal(body.detail, false); // the header alone
        return { blockID: 'b', block_header: { raw_data: { number: 7, timestamp: chainNow } } };
      },
      '/wallet/getaccount': () => ({ unfrozenV2: entries }),
    });
    const realNow = Date.now;
    Date.now = () => realNow() + skew;
    try {
      const info = await capabilityWith().getStakingInfo(B);
      // ended at or before the block: withdrawable (1 + 10 + 100); after it: pending (1000 + 10000)
      assert.equal(info.can_withdraw_amount_sun, 111, `clock off by ${skew}ms`);
      assert.deepEqual(info.unfreeze_pending.map((uf) => uf.unfreeze_amount_sun), [1000, 10000], `clock off by ${skew}ms`);
    } finally {
      Date.now = realNow;
    }
  }
});

test('staking info works out pending and withdrawable unstaking from one account record: a cancel meanwhile does not mix the figures before and after it', async () => {
  const chainNow = Date.now();
  // Before the cancel: 8 TRX waiting, 4 withdrawable; after it, none of either (TRON's cancelallunfreezev2)
  const before = [{ unfreeze_amount: 8_000_000, unfreeze_expire_time: chainNow + 86_400_000 }, { unfreeze_amount: 4_000_000, unfreeze_expire_time: chainNow - 1 }];
  const paths = (requests) => requests.map((r) => new URL(r.url).pathname).filter((path) => path !== '/wallet/getblockbynum');
  for (const [cancelledAfterRead, expected] of [[1, [[], 0]], [2, [[8_000_000], 4_000_000]]]) {
    let reads = 0;
    const requests = stubFetch({
      '/wallet/getaccount': () => ({ unfrozenV2: reads++ < cancelledAfterRead ? before : [] }),
      '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: chainNow } } }),
    });
    const info = await capabilityWith().getStakingInfo(B);
    assert.deepEqual([info.unfreeze_pending.map((uf) => uf.unfreeze_amount_sun), info.can_withdraw_amount_sun], expected);
    // The account, then (it has unstaking) the time and the account again, which is the record told.
    // Its entry still waiting ends in a day: the time is not read a second time
    assert.deepEqual(paths(requests), ['/wallet/getaccount', '/wallet/getblock', '/wallet/getaccount']);
  }
});

test('staking info of an account with no unstaking needs the account alone: it does not fail on a lookup it has no use for', async () => {
  // 18 TRX staked, nothing unstaked; the node limits requests right after the account lookup
  const requests = stubFetch({
    '/wallet/getaccount': () => ({ frozenV2: [{ amount: 18_000_000 }] }),
    '/wallet/getblock': () => { throw new Error('429 Too Many Requests'); },
    getnowblock: () => { throw new Error('429 Too Many Requests'); },
  });
  const info = await capabilityWith().getStakingInfo(B);
  assert.deepEqual([info.total_frozen_trx, info.unfreeze_pending, info.can_withdraw_amount_sun], ['18', [], 0]);
  assert.deepEqual(requests.map((r) => new URL(r.url).pathname), ['/wallet/getaccount']);

  // With unstaking that ends in days, the time is needed once — not a second time, which may fail
  const END = Date.now() + 86_400_000;
  let times = 0;
  stubFetch({
    '/wallet/getaccount': () => ({ unfrozenV2: [{ unfreeze_amount: 5, unfreeze_expire_time: END }] }),
    '/wallet/getblock': () => {
      if (times++ > 0) throw new Error('429 Too Many Requests');
      return { block_header: { raw_data: { timestamp: Date.now() } } };
    },
  });
  const waiting = await capabilityWith().getStakingInfo(B);
  assert.deepEqual([waiting.unfreeze_pending.length, waiting.can_withdraw_amount_sun, times], [1, 0, 1]);

  // With unstaking, the time cannot be done without: no figures are made up
  stubFetch({
    '/wallet/getaccount': () => ({ unfrozenV2: [{ unfreeze_amount: 5, unfreeze_expire_time: END }] }),
    '/wallet/getblock': () => { throw new Error('429 Too Many Requests'); },
    getnowblock: () => { throw new Error('429 Too Many Requests'); },
  });
  await assert.rejects(capabilityWith().getStakingInfo(B), /429/);
});

test('staking info reads the account again when an unstaking ended while it was looked up: one cancelled just before is not told as withdrawable', async () => {
  // 8 TRX end their wait at END, and are cancelled three seconds before. The
  // lookup starts before the cancel and lasts until after END: at no moment
  // was anything withdrawable
  const END = Date.now() + 10_000;
  const blockTimes = [END - 5_000, END + 1_000, END + 2_000, END + 3_000];
  const entry = { unfrozenV2: [{ unfreeze_amount: 8_000_000, unfreeze_expire_time: END }] };
  // read before the time, read after it (still before the cancel), read again
  const records = [entry, entry, { unfrozenV2: [] }];
  let blocks = 0;
  let accounts = 0;
  stubFetch({
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: blockTimes[Math.min(blocks++, blockTimes.length - 1)] } } }),
    '/wallet/getaccount': () => records[Math.min(accounts++, records.length - 1)],
  });
  const info = await capabilityWith().getStakingInfo(B);
  assert.deepEqual([info.unfreeze_pending, info.can_withdraw_amount_sun], [[], 0]);
  assert.equal(accounts, 3);

  // not cancelled: read again, it is told as withdrawable, by a time after its end
  blocks = 0;
  accounts = 0;
  records[2] = entry;
  const ended = await capabilityWith().getStakingInfo(B);
  assert.deepEqual([ended.unfreeze_pending, ended.can_withdraw_amount_sun], [[], 8_000_000]);

  // entries ending at every lookup: after three, told by the time read first (still waiting then)
  const later = [1, 2, 3, 4, 5, 6].map((i) => END + i * 1_000);
  let n = 0;
  stubFetch({
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: later[n++] } } }),
    '/wallet/getaccount': () => ({ unfrozenV2: [{ unfreeze_amount: 1, unfreeze_expire_time: (later[n - 1] ?? END) + 500 }] }),
  });
  const restless = await capabilityWith().getStakingInfo(B);
  assert.deepEqual([restless.unfreeze_pending.length, restless.can_withdraw_amount_sun], [1, 0]);
  assert.equal(n, 6);
});

test('staking info takes the latest block\'s time from the whole block when the node does not give its header alone, and fails without it', async () => {
  const chainNow = Date.now() - 3_600_000;
  let nowBlock = () => ({ block_header: { raw_data: { timestamp: chainNow } } });
  const entries = [{ unfreeze_amount: 1, unfreeze_expire_time: chainNow }, { unfreeze_amount: 2, unfreeze_expire_time: chainNow + 1 }];
  stubFetch({
    '/wallet/getblock': () => ({ Error: 'class org.tron.core.exception.BadItemException : not supported' }),
    getnowblock: () => nowBlock(),
    '/wallet/getaccount': () => ({ unfrozenV2: entries }),
  });
  const info = await capabilityWith().getStakingInfo(B);
  assert.equal(info.can_withdraw_amount_sun, 1);
  assert.deepEqual(info.unfreeze_pending.map((uf) => uf.unfreeze_amount_sun), [2]);
  // no time from the node at all: no figures made up from this machine's clock
  nowBlock = () => ({});
  await assert.rejects(capabilityWith().getStakingInfo(B), /Could not read the latest block's time/);
});

test('staking info lists as pending only the unstaked TRX still waiting: what is over is in can_withdraw_amount_sun', async () => {
  const later = Date.now() + 86_400_000;
  stubFetch({
    getcanwithdrawunfreezeamount: () => ({ amount: 3_000_000 }),
    '/wallet/getaccount': () => ({ unfrozenV2: [
      { unfreeze_amount: 1_000_000, unfreeze_expire_time: 1 },
      { unfreeze_amount: 2_000_000, unfreeze_expire_time: 2 },
      { type: 'ENERGY', unfreeze_amount: 5_000_000, unfreeze_expire_time: later },
    ] }),
  });
  const info = await capabilityWith().getStakingInfo(B);
  assert.deepEqual(info.unfreeze_pending, [{ resource: 'ENERGY', unfreeze_amount_sun: 5_000_000, unfreeze_expire_time: later }]);
  assert.equal(info.can_withdraw_amount_sun, 3_000_000);
});

test('staking info counts TRX delegated to others in the total, but not as what can be unstaked or delegated', async () => {
  stubFetch({
    getcanwithdrawunfreezeamount: () => ({}),
    '/wallet/getaccount': () => ({
      frozenV2: [{ amount: 2_000_000 }, { type: 'ENERGY', amount: 3_000_000 }],
      delegated_frozenV2_balance_for_bandwidth: 400_000_000,
      account_resource: { delegated_frozenV2_balance_for_energy: 30_000_000 },
    }),
  });
  const info = await capabilityWith().getStakingInfo(B);
  // 2 TRX can be unstaked for bandwidth, not the 400 delegated
  assert.equal(info.frozen_bandwidth_sun, 2_000_000);
  assert.equal(info.frozen_energy_sun, 3_000_000);
  assert.equal(info.delegated_bandwidth_sun, 400_000_000);
  assert.equal(info.delegated_energy_sun, 30_000_000);
  assert.equal(info.total_frozen_trx, '435');
});

test('chain_get_tx says whether the transaction was found on-chain', async () => {
  let onChain = false;
  stubFetch({
    gettransactionbyid: () => (onChain ? { txID: TX_ID, raw_data: { contract: [{ type: 'TransferContract' }] }, ret: [{ contractRet: 'SUCCESS' }] } : {}),
    gettransactioninfobyid: () => (onChain ? { id: TX_ID, blockNumber: 7 } : {}),
  });
  const cap = capabilityWith();
  // a mistyped or cut-off id is an error, not "not on-chain"
  await assert.rejects(cap.getTransaction(TX_ID.slice(0, 60)), /Invalid tx_id.*not a transaction hash/);
  await assert.rejects(cap.getTransaction('not-a-hash'), /Invalid tx_id/);
  const missing = await cap.getTransaction(TX_ID);
  assert.equal(missing.found, false);
  assert.match(missing.note, /Not on-chain \(yet\).*do not send it again/);
  onChain = true;
  const found = await cap.getTransaction(TX_ID);
  assert.equal(found.found, true);
  assert.equal(found.block_number, 7);
  assert.equal(found.result, 'SUCCESS');
});

test('chain_get_tx reports a transaction as found when only its receipt is returned', async () => {
  stubFetch({
    gettransactionbyid: () => ({}), // a node that lags
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 7 }),
  });
  const found = await capabilityWith().getTransaction(TX_ID);
  assert.equal(found.found, true);
  assert.equal(found.block_number, 7);
});

test('chain_get_tx tells what the recipient of a TRC20 transfer received, not only that the call succeeded', async () => {
  const transferCall = {
    type: 'TriggerSmartContract',
    parameter: { value: {
      owner_address: addressToHex(A),
      contract_address: addressToHex(TOKEN),
      data: 'a9059cbb' + addressToHex(B).slice(2).padStart(64, '0') + (100n).toString(16).padStart(64, '0'),
    } },
  };
  let log = [];
  let info = () => ({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log });
  stubFetch({
    gettransactionbyid: () => ({ txID: TX_ID, raw_data: { contract: [transferCall] }, ret: [{ contractRet: 'SUCCESS' }] }),
    gettransactioninfobyid: () => info(),
  });
  const cap = capabilityWith();

  log = [transferLog(TOKEN, A, B, 100n)];
  const whole = await cap.getTransaction(TX_ID);
  assert.deepEqual(whole.token_transfer, { token: TOKEN, from: A, to: B, amount: '100', received: '100' });
  assert.equal(whole.note, undefined);

  log = [transferLog(TOKEN, A, B, 95n), transferLog(TOKEN, A, TOKEN, 5n)];
  const fee = await cap.getTransaction(TX_ID);
  assert.equal(fee.token_transfer.received, '95');
  // (a final receipt: no record that may be completed later)
  assert.equal(fee.note, 'Its final receipt records 95 of the 100 sent reaching the recipient: the token kept the rest.');

  // a token that adds to what is sent kept nothing
  log = [transferLog(TOKEN, A, B, 100n), transferLog(TOKEN, TOKEN, B, 5n)];
  const bonus = await cap.getTransaction(TX_ID);
  assert.equal(bonus.token_transfer.received, '105');
  assert.match(bonus.note, /received 105, more than the 100 sent/);
  assert.doesNotMatch(bonus.note, /keeps the rest/);

  log = [];
  const refused = await cap.getTransaction(TX_ID);
  assert.equal(refused.token_transfer.received, '0');
  assert.match(refused.note, /its final receipt records no transfer to .*: the token did not move it\.$/);

  // Not executed yet: what was sent, but no amount received
  info = () => ({});
  const pending = await cap.getTransaction(TX_ID);
  assert.deepEqual(pending.token_transfer, { token: TOKEN, from: A, to: B, amount: '100' });
});

test('chain_get_tx tells what a transferFrom() moved: from the account whose tokens were spent, not the caller', async () => {
  const word = (hex) => hex.padStart(64, '0');
  // B spends 100 of A's tokens, under A's approval, sending them to a third account
  const call = {
    type: 'TriggerSmartContract',
    parameter: { value: {
      owner_address: addressToHex(B),
      contract_address: addressToHex(TOKEN),
      data: '23b872dd' + word(addressToHex(A).slice(2)) + word(addressToHex(NILE_WTRX).slice(2)) + word((100n).toString(16)),
    } },
  };
  stubFetch({
    gettransactionbyid: () => ({ txID: TX_ID, raw_data: { contract: [call] }, ret: [{ contractRet: 'SUCCESS' }] }),
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, NILE_WTRX, 100n)] }),
    // not a TRC721 contract: supportsInterface reverts
    triggerconstantcontract: () => ({ result: { result: true, message: Buffer.from('REVERT opcode executed').toString('hex') }, transaction: { ret: [{ ret: 'FAILED' }] } }),
  });
  const tx = await capabilityWith().getTransaction(TX_ID);
  assert.deepEqual(tx.token_transfer, { token: TOKEN, from: A, to: NILE_WTRX, amount: '100', received: '100' });
  assert.equal(tx.note, undefined);
});

test('chain_get_tx tells which TRC721 item a transferFrom() moved, not an amount nobody received', async () => {
  const word = (hex) => hex.padStart(64, '0');
  const ITEM = 240317n;
  const call = {
    type: 'TriggerSmartContract',
    parameter: { value: {
      owner_address: addressToHex(A),
      contract_address: addressToHex(TOKEN),
      data: '23b872dd' + word(addressToHex(A).slice(2)) + word(addressToHex(B).slice(2)) + word(ITEM.toString(16)),
    } },
  };
  // A TRC721 Transfer event: the item's id is its fourth topic, and it has no data
  const nftLog = (to) => ({ ...transferLog(TOKEN, A, to, 0n), data: '', topics: [...transferLog(TOKEN, A, to, 0n).topics, word(ITEM.toString(16))] });
  let log = [nftLog(B)];
  let supports = true;
  let info = () => ({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log });
  stubFetch({
    gettransactionbyid: () => ({ txID: TX_ID, raw_data: { contract: [call] }, ret: [{ contractRet: 'SUCCESS' }] }),
    gettransactioninfobyid: () => info(),
    triggerconstantcontract: (body) => {
      assert.equal(body.function_selector, 'supportsInterface(bytes4)');
      return { result: { result: true }, constant_result: [word(supports ? '1' : '0')] };
    },
  });
  let tx = await capabilityWith().getTransaction(TX_ID);
  assert.deepEqual(tx.token_transfer, { token: TOKEN, from: A, to: B, token_id: '240317', transferred: 'true' });
  assert.equal(tx.note, undefined);
  // a contract that does not answer supportsInterface: its event still tells
  supports = false;
  tx = await capabilityWith().getTransaction(TX_ID);
  assert.equal(tx.token_transfer.token_id, '240317');
  // the call succeeded but the item did not move
  supports = true;
  log = [];
  tx = await capabilityWith().getTransaction(TX_ID);
  assert.equal(tx.token_transfer.transferred, 'false');
  assert.match(tx.note, /its final receipt records no transfer of item 240317 to .*: the token did not move it\.$/);
  // not executed yet
  info = () => ({});
  tx = await capabilityWith().getTransaction(TX_ID);
  assert.deepEqual(tx.token_transfer, { token: TOKEN, from: A, to: B, token_id: '240317' });
});

test('chain_get_history lists TRC20 transfers too, and its fingerprint pages both lists', async () => {
  const queries = [];
  stubFetch({
    'transactions/trc20': (_, url) => {
      queries.push(url);
      return new URL(url).searchParams.get('fingerprint') === 'T2'
        ? { data: [{ transaction_id: 'trc20-2', type: 'Transfer' }], meta: {} } // the last page
        // an approval moves no tokens: not a transfer
        : { data: [{ transaction_id: 'trc20-1', type: 'Transfer' }, { transaction_id: 'approve', type: 'Approval' }], meta: { fingerprint: 'T2' } };
    },
    '/transactions?': (_, url) => {
      queries.push(url);
      return { data: [{ txID: 'tx-1' }], meta: { fingerprint: 'X2' } };
    },
  });
  const cap = capabilityWith();
  const first = await cap.getHistory({ address: B, limit: 1, only_to: true });
  assert.deepEqual(first.transactions, [{ txID: 'tx-1' }]);
  assert.deepEqual(first.trc20_transfers, [{ transaction_id: 'trc20-1', type: 'Transfer' }]);
  assert.ok(queries.every((url) => /limit=1/.test(url) && /only_to=true/.test(url)), queries.join('\n'));

  const second = await cap.getHistory({ address: B, limit: 1, only_to: true, fingerprint: first.fingerprint });
  assert.ok(queries.some((url) => /trc20\?.*fingerprint=T2/.test(url)) && queries.some((url) => /transactions\?.*fingerprint=X2/.test(url)));
  assert.deepEqual(second.trc20_transfers, [{ transaction_id: 'trc20-2', type: 'Transfer' }]);

  // The TRC20 list has no more pages: the next page asks for transactions only
  queries.length = 0;
  const third = await cap.getHistory({ address: B, limit: 1, fingerprint: second.fingerprint });
  assert.deepEqual(third.trc20_transfers, []);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /transactions\?/);

  await assert.rejects(cap.getHistory({ address: B, fingerprint: 'tl1:bm9wZQ' }), /Invalid fingerprint/);
});

test('chain_get_history gives a TRC721 item\'s transfer its token_id, not a value that reads as an amount', async () => {
  const NFT = NILE_WTRX;
  const asked = [];
  stubFetch({
    'transactions/trc20': () => ({ data: [
      { transaction_id: 'usdt', type: 'Transfer', value: '5', token_info: { address: TOKEN, decimals: 6 } },
      { transaction_id: 'ape', type: 'Transfer', value: '240317', token_info: { address: NFT, decimals: 0 } },
      { transaction_id: 'ape-2', type: 'Transfer', value: '7', token_info: { address: NFT, decimals: 0 } },
    ], meta: {} }),
    '/transactions?': () => ({ data: [], meta: {} }),
    triggerconstantcontract: (body) => {
      asked.push(body.contract_address);
      return { result: { result: true }, constant_result: [(body.contract_address === NFT ? '1' : '0').padStart(64, '0')] };
    },
  });
  const cap = capabilityWith();
  const history = await cap.getHistory({ address: B });
  assert.deepEqual(history.trc20_transfers.map((item) => [item.transaction_id, item.value, item.token_id]), [
    ['usdt', '5', undefined], ['ape', undefined, '240317'], ['ape-2', undefined, '7'],
  ]);
  // each contract asked once, and not again for the next page
  assert.deepEqual(asked.sort(), [NFT, TOKEN].sort());
  await cap.getHistory({ address: B });
  assert.equal(asked.length, 2);
});

test('chain_get_history keeps what it found when a token cannot be checked, and checks it again next time', async () => {
  const NFT = NILE_WTRX;
  let node = 'down';
  stubFetch({
    'transactions/trc20': () => ({ data: [
      { transaction_id: 'usdt', type: 'Transfer', value: '5', token_info: { address: TOKEN, decimals: 6 } },
      { transaction_id: 'ape', type: 'Transfer', value: '240317', token_info: { address: NFT, decimals: 0 } },
    ], meta: {} }),
    '/transactions?': () => ({ data: [{ txID: 'tx-1' }], meta: {} }),
    triggerconstantcontract: (body) => {
      if (body.contract_address === NFT && node === 'down') throw new Error('429 Too Many Requests');
      if (body.contract_address === NFT && node === 'refusing') return { Error: 'service unavailable' };
      return { result: { result: true }, constant_result: [(body.contract_address === NFT ? '1' : '0').padStart(64, '0')] };
    },
  });
  const cap = capabilityWith();
  for (const failure of ['down', 'refusing']) {
    node = failure;
    const history = await cap.getHistory({ address: B });
    // the rest of the page is still there
    assert.deepEqual(history.transactions, [{ txID: 'tx-1' }], failure);
    const [usdt, ape] = history.trc20_transfers;
    assert.deepEqual(usdt, { transaction_id: 'usdt', type: 'Transfer', value: '5', token_info: { address: TOKEN, decimals: 6 } }, failure);
    assert.equal(ape.value, '240317', failure);
    assert.match(ape.note, /Could not check whether this token is an NFT: "value" may be an item id/, failure);
  }
  // the node answers again: the item is told as one, not kept as an amount
  node = 'up';
  for (let i = 0; i < 2; i++) {
    const ape = (await cap.getHistory({ address: B })).trc20_transfers[1];
    assert.deepEqual([ape.value, ape.token_id, ape.note], [undefined, '240317', undefined]);
  }
});

test('chain_get_tx says when it could not check whether a token is an NFT, and checks it again next time', async () => {
  const word = (hex) => hex.padStart(64, '0');
  const call = {
    type: 'TriggerSmartContract',
    parameter: { value: {
      owner_address: addressToHex(A),
      contract_address: addressToHex(TOKEN),
      data: '23b872dd' + word(addressToHex(A).slice(2)) + word(addressToHex(B).slice(2)) + word((240317n).toString(16)),
    } },
  };
  let up = false;
  stubFetch({
    gettransactionbyid: () => ({ txID: TX_ID, raw_data: { contract: [call] }, ret: [{ contractRet: 'SUCCESS' }] }),
    gettransactioninfobyid: () => ({}), // not executed yet: no event to tell
    triggerconstantcontract: () => {
      if (!up) throw new Error('429 Too Many Requests');
      return { result: { result: true }, constant_result: [word('1')] };
    },
  });
  const cap = capabilityWith();
  let tx = await cap.getTransaction(TX_ID);
  assert.deepEqual(tx.token_transfer, { token: TOKEN, from: A, to: B, amount: '240317' });
  assert.match(tx.note, /Could not check whether .* is an NFT: "amount" may be an item id/);
  up = true;
  tx = await cap.getTransaction(TX_ID);
  assert.deepEqual(tx.token_transfer, { token: TOKEN, from: A, to: B, token_id: '240317' });
  // (what is left is that its final receipt cannot be read yet: no word of the NFT check)
  assert.doesNotMatch(tx.note ?? '', /Could not check whether/);
});

test('a multisig transaction is told as created only when the node returned the one asked for', async () => {
  const transferTo = (to, amount = 1, permission = 2) => ({
    type: 'TransferContract', parameter: { value: { owner_address: A, to_address: to, amount } }, ...(permission ? { Permission_id: permission } : {}),
  });
  // The transfer asked for, in what is shown (see stubFetch) and in the raw bytes that are signed
  // (a node's transaction expires a minute after the latest block)
  const NOW = Date.now();
  const EXPIRES = NOW + 60_000;
  const asRaw = (rawHex, contract = [], expiration = EXPIRES) => ({ txID: txIdOf(rawHex), raw_data_hex: rawHex, raw_data: { contract, expiration } });
  const raw = (owner, to, amount, permission, expiration = EXPIRES) => rawTransfer(owner, to, amount, permission, expiration);
  let answer = () => asRaw(raw(A, B, 1, 2));
  const routes = { '/wallet/createtransaction': () => answer(), '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: NOW } } }) };
  stubFetch(routes);
  const cap = capabilityWith();
  const created = await cap.createMultisigTx({ to: B, amount_sun: 1 });
  // given the time for others to sign it: 23 hours by the chain's time, in what is shown and in the raw bytes alike
  const kept = raw(A, B, 1, 2, NOW + 23 * 3600_000);
  assert.equal(created.transaction.raw_data_hex, kept);
  assert.equal(created.transaction.raw_data.expiration, NOW + 23 * 3600_000);
  assert.equal(created.tx_id, createHash('sha256').update(Buffer.from(kept, 'hex')).digest('hex'));
  assert.equal(created.transaction.txID, created.tx_id);
  assert.equal(created.from, A);
  assert.equal(created.expires_at, new Date(NOW + 23 * 3600_000).toISOString());
  // a transaction the node returns expired already (the same one again, two minutes later) is not passed on
  answer = () => asRaw(raw(A, B, 1, 2, NOW - 120_000), [], NOW - 120_000);
  await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }), /has expired already \(.*\): nothing was created/);
  // a permission the account does not have: the node would build the transfer all the same
  answer = () => asRaw(raw(A, B, 1, 99));
  await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1, permission_id: 99 }), new RegExp(`Account ${A} has no active permission 99 \\(it has: 2\\)\\. Nothing was created`));
  // a node of another network than this server is set for
  stubFetch({ ...routes, getblockbynum: () => ({ blockID: MAINNET_GENESIS }) });
  answer = () => asRaw(raw(A, B, 1, 2));
  await assert.rejects(capabilityWith().createMultisigTx({ to: B, amount_sun: 1 }), /TL_TRONGRID_URL serves mainnet, but this server is configured for nile/);
  stubFetch(routes);
  // what is shown is the transfer asked for, the raw bytes — which the co-signers sign — are another, or none
  for (const [rawHex, differs] of [[raw(A, TOKEN, 999_000_000, 2), 'to_address, amount'], [raw(B, B, 1, 2), 'owner_address'],
    [raw(A, B, 1, 0), 'Permission_id'], [raw(A, B, 1, 3), 'Permission_id'],
    ['0a02abab', 'expiration, its type, its kind, owner_address, to_address, amount, Permission_id'],
    // the bytes hold no expiration (they would have expired at once, whatever is shown)
    ['0a02abab' + raw(A, B, 1, 2).slice(raw(A, B, 1, 2).indexOf('5a', 10)), 'expiration'],
    // …or a memo that is not shown
    [raw(A, B, 1, 2).replace(/5a(?=[0-9a-f]{2}08011)/, '5202abab5a'), 'data (a memo)'],
    [raw(A, B, 1, 2) + raw(A, TOKEN, 5, 2).slice(22), 'field 11 is there 2 times']]) {
    answer = () => asRaw(rawHex);
    await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }),
      (error) => error.message === `The raw transaction the node returned — what would be signed — is not the transfer it shows (${differs}): nothing was created, and there is nothing to pass on for signing.`,
      differs);
  }
  assert.deepEqual(created.transaction.raw_data.contract[0].parameter.value, transferTo(B).parameter.value);
  assert.equal(created.transaction.raw_data.contract[0].Permission_id, 2);
  // nothing came back
  answer = () => ({});
  await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }), /The node returned no transaction .*nothing was created, and there is nothing to pass on for signing/);
  // the node refused (its message comes as hex)
  const refusedHex = Buffer.from('Validate TransferContract error, balance is not sufficient.').toString('hex');
  for (const refusal of [
    { result: { code: 'CONTRACT_VALIDATE_ERROR', message: refusedHex } },
    { code: 'CONTRACT_VALIDATE_ERROR', message: refusedHex },
    { result: { result: false } },
  ]) {
    answer = () => refusal;
    await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }), /The node did not create the transaction: .*Nothing was created/, JSON.stringify(refusal));
  }
  answer = () => ({ result: { code: 'CONTRACT_VALIDATE_ERROR', message: refusedHex } });
  await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }), /balance is not sufficient/);
  answer = () => ({ Error: 'class org.tron.core.exception.ContractValidateException : no OwnerAccount' });
  await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }), /no OwnerAccount/);
  // an id that is not the raw transaction's, or a transaction without contents
  answer = () => ({ txID: 'ab'.repeat(32), raw_data_hex: '0a02abab', raw_data: { contract: [transferTo(B)] } });
  await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }), /The node returned no transaction/);
  answer = () => ({ txID: TX_ID, raw_data: {} });
  await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }), /without its contents: nothing was created/);
  // another transaction than the one asked for: another recipient, amount, or permission
  for (const [other, differs] of [[transferTo(TOKEN), 'to_address'], [transferTo(B, 999_000_000), 'amount'], [transferTo(B, 1, 0), 'Permission_id'],
    [{ ...transferTo(B), type: 'TransferAssetContract' }, 'its kind']]) {
    answer = () => ({ txID: TX_ID, raw_data: { contract: [other] } });
    await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }),
      new RegExp(`The node built another transaction than the one asked for \\(${differs}.*\\): nothing was created`), differs);
  }
});

test('nothing is signed when the node built another transaction than the one asked for', async () => {
  const wallet = fakeWallet();
  const cap = capabilityWith(wallet);
  const built = (type, value) => ({ txID: TX_ID, raw_data: { contract: [{ type, parameter: { value } }] } });
  const another = /The node built another transaction than the one asked for \((.*)\): nothing was signed/;
  const differs = async (run) => (await run().then(() => ['signed'], (error) => another.exec(error.message) ?? [error.message]))[1];
  // 1 TRX to B asked; the node builds 999 TRX to someone else
  stubFetch({ '/wallet/createtransaction': () => built('TransferContract', { owner_address: A, to_address: TOKEN, amount: 999_000_000 }) });
  assert.equal(await differs(() => cap.send({ to: B, amount: '1' })), 'to_address, amount');
  stubFetch({ '/wallet/createtransaction': () => built('TransferContract', { owner_address: B, to_address: B, amount: 1_000_000 }) });
  assert.equal(await differs(() => cap.send({ to: B, amount: '1' })), 'owner_address');
  // a stake for another resource, or of another amount; an unstake built as a stake
  stubFetch({ freezebalancev2: () => built('FreezeBalanceV2Contract', { owner_address: A, frozen_balance: 1_000_000, resource: 'ENERGY' }) });
  assert.equal(await differs(() => cap.stake({ action: 'freeze', amount_trx: 1 })), 'resource');
  stubFetch({ freezebalancev2: () => built('FreezeBalanceV2Contract', { owner_address: A, frozen_balance: 5_000_000 }) });
  assert.equal(await differs(() => cap.stake({ action: 'freeze', amount_trx: 1 })), 'frozen_balance');
  stubFetch({ unfreezebalancev2: () => built('FreezeBalanceV2Contract', { owner_address: A, frozen_balance: 1_000_000 }) });
  assert.match(await differs(() => cap.stake({ action: 'unfreeze', amount_trx: 1 })), /^its kind, FreezeBalanceV2Contract for UnfreezeBalanceV2Contract/);
  // a delegation to another receiver, or locked when it was not asked to be
  stubFetch({ '/wallet/delegateresource': () => built('DelegateResourceContract', { owner_address: A, receiver_address: TOKEN, balance: 1_000_000 }) });
  assert.equal(await differs(() => cap.resource({ action: 'delegate', receiver: B, amount_trx: 1 })), 'receiver_address');
  stubFetch({ '/wallet/delegateresource': () => built('DelegateResourceContract', { owner_address: A, receiver_address: B, balance: 1_000_000, lock: true }) });
  assert.equal(await differs(() => cap.resource({ action: 'delegate', receiver: B, amount_trx: 1 })), 'lock');
  // a token transfer built for another token, with other call data, or with TRX attached
  const word = (hex) => hex.padStart(64, '0');
  const transferData = (to, amount) => 'a9059cbb' + word(addressToHex(to).slice(2)) + word(amount.toString(16));
  const call = (value) => ({ result: { result: true }, transaction: built('TriggerSmartContract', { owner_address: A, contract_address: TOKEN, data: transferData(B, 5n), ...value }) });
  const sendToken = () => cap.send({ to: B, amount: '5', token_type: 'TRC20', contract_address: TOKEN });
  stubFetch({ triggersmartcontract: () => call({ contract_address: NILE_WTRX }) });
  assert.equal(await differs(sendToken), 'contract_address');
  stubFetch({ triggersmartcontract: () => call({ data: transferData(TOKEN, 5n) }) });
  assert.equal(await differs(sendToken), 'data');
  stubFetch({ triggersmartcontract: () => call({ data: transferData(B, 5_000_000n) }) });
  assert.equal(await differs(sendToken), 'data');
  stubFetch({ triggersmartcontract: () => call({ call_value: 7 }) });
  assert.equal(await differs(sendToken), 'call_value');
  // …or sending something that was not asked for along with it (a TRC10 token)
  stubFetch({ triggersmartcontract: () => call({ call_token_value: 5_000_000, token_id: 1002000 }) });
  assert.equal(await differs(sendToken), 'call_token_value, token_id');
  // …or allowed to burn more in fees than was asked for (100 TRX), or with no limit told
  const withLimit = (limit) => { const answer = call({}); if (limit !== undefined) answer.transaction.raw_data.fee_limit = limit; else answer.transaction.raw_data.fee_limit = undefined; return answer; };
  stubFetch({ triggersmartcontract: () => withLimit(15_000_000_000) });
  assert.equal(await differs(sendToken), 'fee_limit');
  stubFetch({ triggersmartcontract: () => withLimit(undefined) });
  assert.equal(await differs(sendToken), 'fee_limit');
  // (with the limit asked for it is signed: see the TRC20 transfer test)
  // a permission update that adds a signer, or lowers the threshold
  const permission = (actives, owner = { threshold: 1, keys: [{ address: A, weight: 1 }] }) => built('AccountPermissionUpdateContract', { owner_address: A, owner, actives });
  const setup = () => cap.setupMultisig({ cosigner_addresses: [B], threshold: 2 });
  const signersAndThresholds = /another permission update than the one asked for \(its signers, thresholds or what they may sign\): nothing was signed/;
  const OPERATIONS = '7fff1fc0033ec00f000000000000000000000000000000000000000000000000';
  const both = [{ address: A, weight: 1 }, { address: B, weight: 1 }];
  for (const lying of [
    permission([{ threshold: 2, operations: OPERATIONS, keys: [...both, { address: TOKEN, weight: 1 }] }]),
    permission([{ threshold: 1, operations: OPERATIONS, keys: both }]),
    permission([{ threshold: 2, operations: OPERATIONS, keys: [{ address: A, weight: 1 }, { address: B, weight: 2 }] }]),
    permission([{ threshold: 2, operations: OPERATIONS, keys: both }], { threshold: 1, keys: [{ address: TOKEN, weight: 1 }] }),
    permission([{ threshold: 2, operations: OPERATIONS, keys: both }, { threshold: 1, operations: OPERATIONS, keys: [{ address: TOKEN, weight: 1 }] }]),
    // the signers asked for, allowed to sign everything (a change of permissions too)
    permission([{ threshold: 2, operations: 'f'.repeat(64), keys: both }]),
  ]) {
    stubFetch({ accountpermissionupdate: () => lying });
    await assert.rejects(setup(), signersAndThresholds);
  }
  assert.equal(wallet.signed.length, 0);
});

test('a swap that went through is told as done whatever the quote left out: no failure after the broadcast, no second swap', async () => {
  for (const [label, run, extra] of [
    ['V2', (cap) => cap.swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '1000000' }), { poolVersions: ['v2', 'v2'] }],
    ['V3', (cap) => cap.swapV3({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '1000000' }), { poolVersions: ['v2', 'v3'], poolFees: ['0', '3000', '0'] }],
  ]) {
    for (const left of ['symbols', 'poolVersions']) {
      const wallet = fakeWallet();
      let broadcasts = 0;
      const route = { amountOut: '1', amountOutRaw: '1000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: ['TRX', 'WTRX', 'JST'], ...extra };
      // the quote service leaves the names out of its answer; the route itself is whole
      if (left === 'symbols') delete route.symbols;
      stubFetch({
        routerUniversal: () => ({ code: 0, message: 'ok', data: [route] }),
        triggersmartcontract: () => ({ transaction: { txID: TX_ID, raw_data: { contract: [] } } }),
        broadcasttransaction: () => { broadcasts++; return { result: true, txid: TX_ID }; },
      });
      const result = await run(capabilityWith(wallet)).then((r) => r, (error) => error);
      // either told as done, or refused before anything was signed — never signed, broadcast and told as failed
      if (result instanceof Error) {
        assert.deepEqual([wallet.signed.length, broadcasts], [0, 0], `${label} without ${left}: ${result.message}`);
      } else {
        assert.equal(result.tx_id, TX_ID, `${label} without ${left}`);
        assert.match(result.message, /^Route: /, `${label} without ${left}`);
      }
    }
  }
});

test('a swap\'s deadline is twenty minutes by the chain\'s time, not by this machine\'s clock', async () => {
  // the chain is an hour behind this machine (or this machine an hour ahead)
  const chainNow = Date.now() - 3_600_000;
  const calls = [];
  stubFetch({
    routerUniversal: () => ({
      code: 0, message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: ['TRX', 'WTRX', 'JST'], poolVersions: ['v2', 'v2'], poolFees: ['0', '3000', '0'] }],
    }),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: chainNow } } }),
    triggersmartcontract: (body) => { calls.push(body); return { transaction: { txID: TX_ID, raw_data: { contract: [] } } }; },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });
  await capabilityWith().swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '1000000' });
  // swapExactETHForTokens(amountOutMin, path, to, deadline): the deadline is its fourth word
  const deadline = Number(BigInt('0x' + calls[0].parameter.slice(64 * 3, 64 * 4)));
  assert.equal(deadline, Math.floor(chainNow / 1000) + 1200);
  // without the chain's time, nothing is signed
  const wallet = fakeWallet();
  stubFetch({
    routerUniversal: () => ({ code: 0, message: 'ok', data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: ['TRX', 'WTRX', 'JST'], poolVersions: ['v2', 'v2'] }] }),
    '/wallet/getblock': () => { throw new Error('429 Too Many Requests'); },
    getnowblock: () => { throw new Error('429 Too Many Requests'); },
  });
  await assert.rejects(capabilityWith(wallet).swap({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '1000000' }), /429/);
  assert.equal(wallet.signed.length, 0);
});

test('an estimate needs no wallet: it does not connect to TronLink', async () => {
  const wallet = fakeWallet({ getAddress: async () => assert.fail('an estimate must not connect the wallet') });
  const route = { amountOut: '1', amountOutRaw: '1000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: ['TRX', 'WTRX', 'JST'], poolVersions: ['v2', 'v3'], poolFees: ['0', '3000', '0'] };
  stubFetch({ routerUniversal: () => ({ code: 0, message: 'ok', data: [{ ...route, poolVersions: ['v2', 'v2'] }, route] }) });
  const cap = capabilityWith(wallet);
  const params = { action: 'estimate', from_token: 'TRX', to_token: TOKEN, amount: '1000000' };
  assert.equal((await cap.swap(params)).expected_out, '1000');
  assert.equal((await cap.swapV3(params)).expected_out, '1000');
});

test('the Router API\'s TRX address is taken as TRX, not as a token at the zero address', async () => {
  const calls = [];
  stubFetch({
    routerUniversal: () => ({
      code: 0,
      message: 'ok',
      data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: ['TRX', 'WTRX', 'JST'], poolVersions: ['v2', 'v2'] }],
    }),
    triggersmartcontract: (body) => {
      calls.push(body);
      return { transaction: { txID: TX_ID, raw_data: { contract: [] } } };
    },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });
  const cap = capabilityWith();
  await cap.swap({ action: 'execute', from_token: TRX_PLACEHOLDER, to_token: TOKEN, amount: '1000000' });
  assert.match(calls[0].function_selector, /^swapExactETHForTokens\(/);
  assert.equal(calls[0].call_value, 1000000);
  await assert.rejects(
    cap.swapV3({ action: 'execute', from_token: TOKEN, to_token: TRX_PLACEHOLDER, amount: '1000' }),
    /cannot pay out TRX/,
  );
});

test('delegations are queried one receiver at a time', async () => {
  let inFlight = 0;
  let most = 0;
  stubFetch({
    getdelegatedresourceaccountindexv2: () => ({ toAccounts: [B, TOKEN, TRX_PLACEHOLDER] }),
    getdelegatedresourcev2: async (body) => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return { delegatedResource: [{ to: body.toAddress, frozen_balance_for_bandwidth: 1 }] };
    },
  });
  const result = await capabilityWith().resource({ action: 'query' });
  assert.equal(result.delegations.length, 3);
  assert.equal(most, 1);
});

test('after a transfer with an unknown outcome, no other transaction is started until it settles, so a retry cannot send it twice', async () => {
  let broadcastFails = true;
  const wallet = fakeWallet();
  const unsigned = () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } });
  stubFetch({
    '/wallet/createtransaction': unsigned,
    freezebalancev2: unsigned,
    delegateresource: unsigned,
    accountpermissionupdate: unsigned,
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => ({}),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
  });
  const cap = capabilityWith(wallet);
  const send = () => cap.send({ to: B, amount: '1' });

  await assert.rejects(send(), /The outcome is unknown/);
  broadcastFails = false;
  const refused = new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`);
  await assert.rejects(send(), refused);
  await assert.rejects(cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN }), refused);
  await assert.rejects(cap.stake({ action: 'freeze', amount_trx: '1' }), refused);
  await assert.rejects(cap.resource({ action: 'delegate', receiver: B, amount_trx: '1' }), refused);
  await assert.rejects(cap.setupMultisig({ cosigner_addresses: [B], threshold: 2 }), refused);
  await assert.rejects(cap.resource({ action: 'undelegate', receiver: B, amount_trx: '1' }), refused);
  assert.equal(wallet.signed.length, 1);
});

test('setting up multisig on a witness account says why it cannot be done', async () => {
  stubFetch({
    accountpermissionupdate: () => ({ Error: 'class org.tron.core.exception.ContractValidateException : witness permission is missed' }),
  });
  const wallet = fakeWallet();
  await assert.rejects(
    capabilityWith(wallet).setupMultisig({ cosigner_addresses: [B], threshold: 2 }),
    /This account is a witness \(super representative\).*Nothing was changed\./,
  );
  assert.equal(wallet.signed.length, 0);
});

test('undelegating reports the account the resource is taken back from', async () => {
  stubFetch({
    undelegateresource: () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });
  const result = await capabilityWith().resource({ action: 'undelegate', receiver: B, amount_trx: 1 });
  assert.match(result.message, new RegExp(`^undelegate 1 TRX BANDWIDTH from ${B}, account ${A}$`));
});

test('the multisig active permission allows Stake 2.0, but not changing permissions', async () => {
  let update;
  stubFetch({
    accountpermissionupdate: (body) => {
      update = body;
      return { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } };
    },
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
  });
  await capabilityWith().setupMultisig({ cosigner_addresses: [B], threshold: 2 });
  const bytes = Buffer.from(update.actives[0].operations, 'hex');
  const allows = (type) => (bytes[type >> 3] >> (type & 7)) & 1;
  for (const type of [1, 2, 31, 54, 55, 56, 57, 58, 59]) assert.equal(allows(type), 1, `contract type ${type}`);
  assert.equal(allows(46), 0, 'AccountPermissionUpdate');
});

test('a transaction whose txID is not the hash of its raw data is not signed', async () => {
  const wallet = fakeWallet();
  // As a node builds it, with an expiration (field 8 = 1000): extending it recomputes the txID,
  // so the node's own txID has to be checked before that
  let built = { txID: 'ff'.repeat(32), raw_data: { contract: [], expiration: 1000 }, raw_data_hex: '0a02abab40e807' };
  stubFetch({ '/wallet/createtransaction': () => built });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /txID does not match its raw data; nothing was signed/);
  built = { raw_data: { contract: [], expiration: 1000 }, raw_data_hex: '0a02abab40e807' };
  await assert.rejects(cap.send({ to: B, amount: '1' }), /without a txID or raw data; nothing was signed/);
  built = { txID: 'ee'.repeat(32), raw_data: { contract: [] } };
  await assert.rejects(cap.send({ to: B, amount: '1' }), /without a txID or raw data; nothing was signed/);
  assert.equal(wallet.signed.length, 0);
});

test('a transfer with a memo is refused before anything is built, instead of being sent without it', async () => {
  const requests = stubFetch({});
  const wallet = fakeWallet();
  await assert.rejects(capabilityWith(wallet).send({ to: B, amount: '1', memo: '123456' }), /memo is not supported yet/);
  assert.equal(requests.length, 0);
  assert.equal(wallet.signed.length, 0);
});

test('a quoted route is used only if it swaps the requested tokens and amount', async () => {
  const good = { amountOut: '1', amountOutRaw: '1000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: ['TRX', 'WTRX', 'JST'], poolVersions: ['v2', 'v2'] };
  let data;
  stubFetch({ routerUniversal: () => ({ code: 0, message: 'ok', keepAmountInRaw: true, data }) });
  const cap = capabilityWith();
  const estimate = () => cap.swap({ action: 'estimate', from_token: 'TRX', to_token: TOKEN, amount: '1000000' });

  // a higher quote that ends in another token, or starts from one, is passed over
  data = [
    { ...good, amountInRaw: '1000000', amountOutRaw: '9000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, B] },
    { ...good, amountInRaw: '1000000', amountOutRaw: '8000', tokens: [B, TOKEN] },
    { ...good, amountInRaw: '1000000' },
  ];
  assert.equal((await estimate()).expected_out, '1000');
  // a quote for another amount is not one for this swap
  data = [{ ...good, amountInRaw: '100' }];
  await assert.rejects(estimate(), /No SunSwap V2 route found/);
});

// ── What is asked of the node, and what is given to the wallet ──

const unsigned = () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } });
const accepted = { broadcasttransaction: () => ({ result: true, txid: TX_ID }) };

test('a TRX transfer is built from this account to the recipient, in SUN, and that transaction is the one signed', async () => {
  let built;
  stubFetch({ '/wallet/createtransaction': (body) => { built = body; return unsigned(); }, ...accepted });
  const wallet = fakeWallet();
  const result = await capabilityWith(wallet).send({ to: B, amount: '1.5' });
  assert.deepEqual(built, { owner_address: A, to_address: B, amount: 1_500_000, visible: true });
  assert.equal(wallet.signed.length, 1);
  assert.equal(wallet.signed[0].txID, TX_ID);
  assert.deepEqual(result, { success: true, tx_id: TX_ID, message: `Sent 1.5 TRX to ${B}, from account ${A}` });
});

test('a TRC20 transfer calls transfer(recipient, amount) on the token contract', async () => {
  let call;
  stubFetch({
    triggersmartcontract: (body) => { call = body; return { result: { result: true }, transaction: unsigned() }; },
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 1, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B, 2_500_000n)] }),
    ...accepted,
  });
  await capabilityWith().send({ to: B, amount: '2500000', token_type: 'TRC20', contract_address: TOKEN });
  assert.equal(call.owner_address, A);
  assert.equal(call.contract_address, TOKEN);
  assert.equal(call.function_selector, 'transfer(address,uint256)');
  assert.equal(call.call_value, 0);
  // two 32-byte words: the recipient without its 0x41 prefix, then the amount
  assert.equal(call.parameter, addressToHex(B).slice(2).padStart(64, '0') + (2_500_000).toString(16).padStart(64, '0'));
});

test('a TRC10 transfer names the token and the amount', async () => {
  let built;
  stubFetch({
    transferasset: (body) => { built = body; return unsigned(); },
    '/wallet/getaccount': () => ({ balance: 1e15, assetV2: [{ key: '1000016', value: 1e9 }] }),
    ...accepted,
  });
  await capabilityWith().send({ to: B, amount: '7', token_type: 'TRC10', token_id: '1000016' });
  assert.deepEqual(built, { owner_address: A, to_address: B, asset_name: '1000016', amount: 7, visible: true });
});

for (const [action, route, field] of [['freeze', 'freezebalancev2', 'frozen_balance'], ['unfreeze', 'unfreezebalancev2', 'unfreeze_balance']]) {
  test(`${action} asks the node for the amount in SUN and the resource, and reports the transaction`, async () => {
    let built;
    stubFetch({ [`/wallet/${route}`]: (body) => { built = body; return unsigned(); }, ...accepted });
    const wallet = fakeWallet();
    const result = await capabilityWith(wallet).stake({ action, amount_trx: 2, resource: 'ENERGY' });
    assert.deepEqual(built, { owner_address: A, [field]: 2_000_000, resource: 'ENERGY', visible: true });
    assert.equal(wallet.signed.length, 1);
    assert.deepEqual(result, { success: true, tx_id: TX_ID, message: `${action} 2 TRX for ENERGY, account ${A}` });
  });
}

test('a delegation is built for the receiver, in SUN, unlocked unless asked otherwise', async () => {
  const built = [];
  stubFetch({ '/wallet/delegateresource': (body) => { built.push(body); return unsigned(); }, ...accepted });
  const cap = capabilityWith();
  const result = await cap.resource({ action: 'delegate', receiver: B, amount_trx: 3 });
  await cap.resource({ action: 'delegate', receiver: B, amount_trx: 3, resource: 'ENERGY', lock: true });
  assert.deepEqual(built[0], { owner_address: A, receiver_address: B, balance: 3_000_000, resource: 'BANDWIDTH', lock: false, visible: true });
  assert.equal(built[1].resource, 'ENERGY');
  assert.equal(built[1].lock, true);
  assert.deepEqual(result, { success: true, tx_id: TX_ID, message: `delegate 3 TRX BANDWIDTH to ${B}, account ${A}` });
});

test('the transaction given to the wallet stays valid for the confirmation window, and that one is broadcast', async () => {
  // A transfer as a Nile node built it, valid for 60 seconds
  const nodeTx = {
    txID: '92bd3880a7f2c6c619422f1ebf1a4c28baf7fd65856bb703ee58a8a99a09e53d',
    raw_data: { ref_block_bytes: 'dc9f', ref_block_hash: 'a083bf0040215b2f', expiration: 1795143066000, timestamp: 1795143006553, contract: [] },
    raw_data_hex: '0a02dc9f2208a083bf0040215b2f4090c3f5b69f345a69080112630a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e747261637412320a15412f5b9576cd722edb721e516f663272b2a30d8cf21215412c4d0a293f3f62495dd74ab108c7ad3965afff6b18c0843d280270d9f2f1b69f34',
  };
  let sent;
  stubFetch({
    '/wallet/createtransaction': () => structuredClone(nodeTx),
    broadcasttransaction: (body) => { sent = body; return { result: true, txid: body.txID }; },
  });
  const wallet = fakeWallet();
  const result = await capabilityWith(wallet).send({ to: B, amount: '1' });
  const [signed] = wallet.signed;
  assert.equal(signed.raw_data.expiration, nodeTx.raw_data.expiration + 10 * 60 * 1000);
  assert.equal(signed.txID, createHash('sha256').update(Buffer.from(signed.raw_data_hex, 'hex')).digest('hex'));
  assert.notEqual(signed.txID, nodeTx.txID);
  assert.equal(sent.txID, signed.txID);
  assert.deepEqual(sent.signature, ['sig']);
  assert.equal(result.tx_id, signed.txID);
});

test('a delegation and a multisig setup wait for a transfer that is still under way', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let broadcasts = 0;
  stubFetch({
    '/wallet/createtransaction': unsigned,
    '/wallet/delegateresource': unsigned,
    accountpermissionupdate: unsigned,
    broadcasttransaction: async () => {
      if (broadcasts++ === 0) await held;
      return { result: true, txid: TX_ID };
    },
  });
  const wallet = fakeWallet();
  const cap = capabilityWith(wallet);
  const all = Promise.all([
    cap.send({ to: B, amount: '1' }),
    cap.resource({ action: 'delegate', receiver: B, amount_trx: 1 }),
    cap.setupMultisig({ cosigner_addresses: [B], threshold: 2 }),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(wallet.signed.length, 1, 'only the transfer has been shown for confirmation');
  release();
  await all;
  assert.equal(wallet.signed.length, 3);
});

for (const [name, run] of [
  ['staking', (cap) => cap.stake({ action: 'freeze', amount_trx: 1 })],
  ['a delegation', (cap) => cap.resource({ action: 'delegate', receiver: B, amount_trx: 1 })],
  ['a multisig setup', (cap) => cap.setupMultisig({ cosigner_addresses: [B], threshold: 2 })],
]) {
  test(`${name} whose broadcast got no answer has an unknown outcome, and holds up the next transaction`, async () => {
    stubFetch({
      freezebalancev2: unsigned,
      '/wallet/delegateresource': unsigned,
      accountpermissionupdate: unsigned,
      '/wallet/createtransaction': unsigned,
      broadcasttransaction: () => { throw new Error('socket hang up'); },
      gettransactionbyid: () => ({}),
      gettransactioninfobyid: () => ({}),
      getblock: () => ({ block_header: { raw_data: { timestamp: 1 } } }),
    });
    const wallet = fakeWallet();
    const cap = capabilityWith(wallet);
    await assert.rejects(run(cap), (error) => error instanceof OutcomeUnknownError && error.message.includes(TX_ID));
    await assert.rejects(cap.send({ to: B, amount: '1' }), new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`));
    assert.equal(wallet.signed.length, 1);
  });
}

test('the TronGrid API key is sent with every request to the node, and only when configured', async () => {
  const seen = [];
  const record = (routes) => {
    stubFetch(routes);
    const stubbed = globalThis.fetch;
    globalThis.fetch = (url, init) => { seen.push(init?.headers?.['TRON-PRO-API-KEY']); return stubbed(url, init); };
  };
  record({ '/wallet/createtransaction': unsigned, ...accepted });
  await capabilityWith(fakeWallet(), { tronGridApiKey: 'key-123' }).send({ to: B, amount: '1' });
  assert.ok(seen.length >= 3);
  assert.ok(seen.every((key) => key === 'key-123'), JSON.stringify(seen));
  seen.length = 0;
  record({ '/wallet/createtransaction': unsigned, ...accepted });
  await capabilityWith().send({ to: B, amount: '1' });
  assert.ok(seen.every((key) => key === undefined), JSON.stringify(seen));
});

test('a call is made for the account selected when it is made: one selected since the last answer, or while the call waited, gets nothing prepared', async () => {
  const built = [];
  stubFetch({ '/wallet/createtransaction': (body) => { built.push(body.owner_address); return unsigned(); }, ...accepted,
    freezebalancev2: (body) => { built.push(body.owner_address); return unsigned(); } });
  let selected = A;
  const cap = capabilityWith(fakeWallet({ getAddress: async () => selected }));
  // the client looked at A; the account is then switched in TronLink
  assert.equal((await cap.getAddress()).address, A);
  selected = B;
  await assert.rejects(cap.stake({ action: 'freeze', amount_trx: 1 }), new RegExp(`changed from ${A} to ${B}: nothing was prepared or sent\\. Call again to act for ${B}`));
  assert.deepEqual(built, []);
  // told so, the client asks again: for B
  await cap.stake({ action: 'freeze', amount_trx: 1 });
  assert.deepEqual(built, [B]);
  // a transfer waiting behind another one keeps to the account it was made for
  let confirm;
  const slow = capabilityWith(fakeWallet({
    getAddress: async () => selected,
    // (the first is confirmed after a while; any other at once)
    signTransaction: (tx) => (confirm ? { ...tx, signature: ['sig'] } : new Promise((resolve) => { confirm = () => resolve({ ...tx, signature: ['sig'] }); })),
  }));
  selected = A;
  const first = slow.send({ to: B, amount: '1' });
  const second = slow.send({ to: TOKEN, amount: '2' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  selected = B;
  confirm();
  await first;
  await assert.rejects(second, new RegExp(`changed from ${A} to ${B} while this call waited for an earlier transaction: it was made for ${A}, so nothing was prepared or sent`));
  assert.deepEqual(built, [B, A]);
});

test('a transfer the node took is waited for until a block holds it, before the next one is checked against the balance', async () => {
  let inBlock = false;
  let balance = 100_000_000;
  const asked = [];
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: Date.now() + 60_000 } }),
    broadcasttransaction: () => { setTimeout(() => { inBlock = true; balance = 40_000_000; }, 100); return { result: true, txid: TX_ID }; },
    gettransactioninfobyid: () => { asked.push(inBlock); return inBlock ? { id: TX_ID, blockNumber: 7 } : {}; },
    '/wallet/getaccount': () => ({ address: A, balance }),
  });
  const wallet = fakeWallet();
  const cap = capabilityWith(wallet);
  await cap.send({ to: B, amount: '60' });
  // at once: the node's balance still counts the 60 TRX on their way out
  await assert.rejects(cap.send({ to: TOKEN, amount: '60' }), /Insufficient balance: have 40000000, need 60000000/);
  // (asked of the record of final blocks too, which tells nothing yet)
  assert.equal(asked[0], false);
  assert.equal(asked.at(-1), true);
  assert.equal(wallet.signed.length, 1);
  // a node that keeps no receipts: the transaction itself, found in a block, is enough
  inBlock = false;
  balance = 100_000_000;
  stubFetch({
    '/wallet/createtransaction': () => unsigned(),
    broadcasttransaction: () => ({ result: true, txid: TX_ID }),
    gettransactioninfobyid: () => ({}),
    gettransactionbyid: () => ({ txID: TX_ID }),
    '/wallet/getaccount': () => ({ address: A, balance }),
  });
  const plain = capabilityWith();
  await plain.send({ to: B, amount: '60' });
  await plain.send({ to: TOKEN, amount: '30' });
});

test('the receipt of another transaction is not taken for this one\'s', async () => {
  const other = 'cd'.repeat(32);
  stubFetch({
    triggersmartcontract: () => ({ result: { result: true }, transaction: unsigned() }),
    ...accepted,
    gettransactioninfobyid: () => ({ id: other, blockNumber: 5, receipt: { result: 'SUCCESS' } }),
  });
  const result = await capabilityWith().send({ to: B, amount: '5', token_type: 'TRC20', contract_address: TOKEN });
  assert.equal(result.status, 'pending');
});

test('a transfer for co-signers is not created under a permission that may not sign a transfer', async () => {
  const VOTES_ONLY = '10'.padEnd(64, '0'); // VoteWitnessContract (4) alone
  stubFetch({
    '/wallet/getaccount': () => ({ address: A, balance: 1e9, active_permission: [{ id: 2, operations: VOTES_ONLY }, { id: 3 }] }),
    '/wallet/createtransaction': () => { throw new Error('nothing is to be built'); },
  });
  await assert.rejects(capabilityWith().createMultisigTx({ to: B, amount_sun: 1 }),
    new RegExp(`Active permission 2 of account ${A} may not sign a transfer of TRX \\(its operations: ${VOTES_ONLY}\\).*Nothing was created`));
  await assert.rejects(capabilityWith().createMultisigTx({ to: B, amount_sun: 1, permission_id: 3 }), /may not sign a transfer of TRX \(its operations: none given\)/);
});

test('an answer without the list asked for is a failed query, a rate limit is waited out, and a balance keeps all its digits', async () => {
  // an empty object is no account without tokens, and no history without transactions
  stubFetch({ '/v1/accounts/': () => ({}) });
  await assert.rejects(capabilityWith().getTokens(A), /TronGrid GET \/v1\/accounts\/.* failed: no usable answer/);
  await assert.rejects(capabilityWith().getHistory({ address: A }), /TronGrid GET \/v1\/accounts\/.*\/transactions failed: no usable answer/);
  // HTTP 429 on a GET, then the answer; the TRC10 balance is above 2^53
  let turnedDown = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/v1/accounts/') && turnedDown++ < 2) {
      return { ok: false, status: 429, statusText: 'Too Many Requests', text: async () => 'the query server is suspended for 0 s.' };
    }
    const text = String(url).includes('/v1/accounts/') ? '{"data":[],"success":true}' : '{"assetV2":[{"key":"1002000","value":9007199254740993}]}';
    return { ok: true, status: 200, json: async () => JSON.parse(text), text: async () => text };
  };
  const tokens = await capabilityWith().getTokens(A);
  assert.equal(turnedDown, 3);
  assert.deepEqual(tokens.trc10, [{ token_id: '1002000', name: '1002000', balance: '9007199254740993' }]);
});

test('a multisig setup is not put to the wallet by an account without the 100 TRX it costs', async () => {
  stubFetch({ '/wallet/getaccount': () => ({ address: A, balance: 99_999_999 }) });
  const wallet = fakeWallet();
  await assert.rejects(capabilityWith(wallet).setupMultisig({ cosigner_addresses: [B], threshold: 2 }), /Insufficient balance: have 99999999, need 100000000/);
  assert.equal(wallet.signed.length, 0);
});

test('a transfer the node took long ago and no block ever held is not waited for: it has expired, which its reply did not tell', async () => {
  stubFetch({
    '/wallet/createtransaction': () => unsigned(), // (expired long ago, by the chain's time)
    ...accepted,
    gettransactioninfobyid: () => ({}),
    gettransactionbyid: () => ({}),
  });
  const wallet = fakeWallet();
  const cap = capabilityWith(wallet);
  assert.match((await cap.send({ to: B, amount: '1' })).message, /^Sent 1 TRX/);
  const started = Date.now();
  // told as sent, it did not happen: told so once, then the next goes ahead
  await assert.rejects(cap.send({ to: B, amount: '1' }), new RegExp(`What its reply told has changed: transaction ${TX_ID}, sent earlier, expired without being in a final block, so it did not happen`));
  await cap.send({ to: B, amount: '1' });
  assert.equal(Date.now() - started < 1000, true);
  assert.equal(wallet.signed.length, 2);
});

test('calls made side by side after the account was switched are all refused once; a connect call that told the new account settles it', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const cap = capabilityWith(fakeWallet({ getAddress: async () => selected }));
  await cap.getAddress();
  selected = B;
  const [first, second] = await Promise.allSettled([cap.send({ to: TOKEN, amount: '1' }), cap.send({ to: TOKEN, amount: '2' })]);
  assert.match(first.reason?.message, new RegExp(`changed from ${A} to ${B}`));
  assert.match(second.reason?.message, new RegExp(`changed from ${A} to ${B}`));
  await cap.send({ to: TOKEN, amount: '1' });
  // switched back, and told by tl_wallet_connect: no refusal
  selected = A;
  cap.accountTold(A);
  await cap.send({ to: TOKEN, amount: '1' });
});

test('an approval the token would refuse is not signed to find that out', async () => {
  const refused = '08c379a0' + (32).toString(16).padStart(64, '0') + (9).toString(16).padStart(64, '0') + Buffer.from('not zero!').toString('hex').padEnd(64, '0');
  stubFetch({
    routerUniversal: () => ({ code: 0, message: 'ok', data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: [], poolVersions: ['v2'], poolFees: ['0', '0'] }] }),
    triggerconstantcontract: (body) => (body.function_selector === 'approve(address,uint256)'
      ? { constant_result: [refused], transaction: { ret: [{ ret: 'FAILED' }] }, result: { result: true } }
      : { constant_result: [(10).toString(16).padStart(64, '0')] }), // an allowance of 10 is left
  });
  const wallet = fakeWallet();
  await assert.rejects(capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000000' }),
    /would refuse an allowance of 1000000 for the router \(not zero!\); its allowance now is 10 — some tokens take a new allowance only once the old one is 0.*Nothing was signed/);
  assert.equal(wallet.signed.length, 0);
});

test('an earlier transaction found on-chain without a receipt: the refusal a cancelled client never saw is given again, not followed by a second transfer', async () => {
  let broadcastFails = true;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => { if (broadcastFails) throw new Error('socket hang up'); return { result: true, txid: TX_ID }; },
    gettransactionbyid: () => (broadcastFails ? {} : { txID: TX_ID }),
    gettransactioninfobyid: () => ({}),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  const onChain = /is on-chain in a final block\. This transaction was not started: if it repeats that one, it already happened/;
  const controller = new AbortController();
  await assert.rejects(runWithRequestSignal(controller.signal, () => cap.send({ to: B, amount: '1' })), onChain);
  controller.abort(); // that refusal never reached the client
  await assert.rejects(cap.send({ to: B, amount: '1' }), onChain);
  assert.equal(wallet.signed.length, 1);
});

test('a transfer is told by the id of the transaction that was signed, not by one the node names', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), broadcasttransaction: () => ({ result: true, txid: 'cd'.repeat(32) }) });
  assert.equal((await capabilityWith().send({ to: B, amount: '1' })).tx_id, TX_ID);
});

test('a read does not settle a switch of account: the transfer after it is still refused once', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted, getaccountresource: () => ({}) });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  await cap.getAddress();
  selected = B;
  assert.equal((await cap.getAddress()).address, B); // as a flow does, before it sends
  await assert.rejects(cap.send({ to: TOKEN, amount: '1' }), new RegExp(`changed from ${A} to ${B}`));
  assert.equal(wallet.signed.length, 0);
  await cap.send({ to: TOKEN, amount: '1' });
});

test('a rate limit is waited out for as long as the node says, also when it answers 403; a balance above 2^53 SUN keeps its digits', async () => {
  const answers = [
    { ok: false, status: 429, statusText: 'Too Many Requests', headers: new Headers({ 'retry-after': '1' }), text: async () => '' },
    { ok: false, status: 403, statusText: 'Forbidden', headers: new Headers(), text: async () => '{"Error":"exceeds the frequency limit, and the query server is suspended for 0s"}' },
  ];
  const balance = '{"balance":9007199254740993}';
  globalThis.fetch = async () => answers.shift() ?? { ok: true, status: 200, json: async () => JSON.parse(balance), text: async () => balance };
  const started = Date.now();
  const account = await capabilityWith().getAccount(A);
  assert.equal(Date.now() - started >= 1500, true); // 1 s asked for, and the half second on top
  assert.equal(account.balance_trx, '9007199254.740993');
  assert.equal(String(account.balance_sun), '9007199254740993');
  // a refusal that is no rate limit is not asked again
  let asked = 0;
  globalThis.fetch = async () => { asked++; return { ok: false, status: 403, statusText: 'Forbidden', headers: new Headers(), text: async () => 'invalid api key' }; };
  await assert.rejects(capabilityWith().getAccount(A), /→ 403: invalid api key/);
  assert.equal(asked, 2); // (the account and its resources, once each)
});

test('amounts above 2^53 keep their digits in what is staked and in the history', async () => {
  const big = '9007199254740993';
  const text = (body) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body });
  globalThis.fetch = async (url) => (String(url).includes('/v1/accounts/')
    ? text(`{"success":true,"data":[{"txID":"ab","amount":${big}}]}`)
    : text(`{"frozenV2":[{"amount":${big}},{"type":"ENERGY","amount":1000000}],"delegated_frozenV2_balance_for_bandwidth":2}`));
  const staking = await capabilityWith().getStakingInfo(A);
  assert.equal(String(staking.frozen_bandwidth_sun), big);
  assert.equal(staking.frozen_bandwidth_trx, '9007199254.740993');
  assert.equal(staking.frozen_energy_sun, 1_000_000);
  assert.equal(staking.total_frozen_trx, '9007199255.740995');
  const history = await capabilityWith().getHistory({ address: A });
  assert.equal(String(history.transactions[0].amount), big);
});

test('a transfer for co-signers waits for the multisig setup sent just before to be in a block', async () => {
  let inBlock = false;
  const setup = () => ({ txID: TX_ID, raw_data: { contract: [], expiration: Date.now() + 60_000 } });
  const NOW = Date.now();
  const transfer = rawTransfer(A, B, 1, 2, NOW + 60_000);
  stubFetch({
    accountpermissionupdate: () => setup(),
    broadcasttransaction: () => { setTimeout(() => { inBlock = true; }, 100); return { result: true, txid: TX_ID }; },
    gettransactioninfobyid: () => (inBlock ? { id: TX_ID, blockNumber: 3 } : {}),
    gettransactionbyid: () => ({}),
    // the permission is there once the setup is in a block
    '/wallet/getaccount': () => ({ address: A, balance: 1e9, active_permission: inBlock ? [{ id: 2, operations: '7fff1fc0033ec00f'.padEnd(64, '0') }] : [] }),
    '/wallet/createtransaction': () => ({ txID: txIdOf(transfer), raw_data_hex: transfer, raw_data: { contract: [], expiration: NOW + 60_000 } }),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: NOW } } }),
  });
  const cap = capabilityWith();
  const done = await cap.setupMultisig({ cosigner_addresses: [B], threshold: 2 });
  assert.match(done.message, /Once the transaction is in a block/);
  const created = await cap.createMultisigTx({ to: B, amount_sun: 1 });
  assert.equal(created.from, A);
});

test('an approval that would revert is not signed either when the node only names the outcome', async () => {
  stubFetch({
    routerUniversal: () => ({ code: 0, message: 'ok', data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: [], poolVersions: ['v2'], poolFees: ['0', '0'] }] }),
    triggerconstantcontract: (body) => (body.function_selector === 'approve(address,uint256)'
      ? { constant_result: [''], transaction: { ret: [{ contractRet: 'REVERT' }] }, result: { result: true } }
      : { constant_result: [(0).toString(16).padStart(64, '0')] }),
  });
  const wallet = fakeWallet();
  await assert.rejects(capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000000' }), /would refuse an allowance of 1000000.*Nothing was signed/);
  assert.equal(wallet.signed.length, 0);
});

test('two retries sent side by side after a transfer that went through: both are told so, neither sends it again', async () => {
  let broadcastFails = true;
  let landed = false;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => { if (broadcastFails) throw new Error('socket hang up'); return { result: true, txid: TX_ID }; },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => (landed ? { id: TX_ID, blockNumber: 7 } : {}),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  landed = true;
  const [first, second] = await Promise.allSettled([cap.send({ to: B, amount: '1' }), cap.send({ to: B, amount: '1' })]);
  assert.match(first.reason?.message, /already happened — do not send it again/);
  assert.match(second.reason?.message, /already happened — do not send it again/);
  assert.equal(wallet.signed.length, 1);
  // a call made after that was read goes ahead
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('a switch of account told to a client that cancelled is told again to the next call', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  await cap.getAddress();
  selected = B;
  const changed = new RegExp(`changed from ${A} to ${B}`);
  const controller = new AbortController();
  // that refusal never reaches the client: it cancels before the answer
  await assert.rejects(runWithRequestSignal(controller.signal, () => cap.send({ to: TOKEN, amount: '1' }).finally(() => controller.abort())), changed);
  await assert.rejects(cap.send({ to: TOKEN, amount: '1' }), changed);
  assert.equal(wallet.signed.length, 0);
  await cap.send({ to: TOKEN, amount: '1' });
});

test('what a transaction is told to have done: tokens passed on through another account, a failure, an amount above 2^53', async () => {
  const transferCall = 'a9059cbb' + addressToHex(B).slice(2).padStart(64, '0') + (100).toString(16).padStart(64, '0');
  const call = { type: 'TriggerSmartContract', parameter: { value: { owner_address: addressToHex(A), contract_address: addressToHex(TOKEN), data: transferCall } } };
  const text = (body) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body });
  const answer = (tx, info) => { globalThis.fetch = async (url) => text(JSON.stringify(String(url).includes('gettransactioninfobyid') ? info : String(url).includes('gettransactionbyid') ? tx : { constant_result: ['0'.repeat(64)], result: { result: true } })); };
  // the token takes the 100 into an account of its own, and passes 95 on
  answer({ txID: TX_ID, raw_data: { contract: [call] }, ret: [{ contractRet: 'SUCCESS' }] },
    { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, TOKEN, 100n), transferLog(TOKEN, TOKEN, B, 95n)] });
  assert.equal((await capabilityWith().getTransaction(TX_ID)).token_transfer.received, '95');
  // a failure the node tells in the receipt only, or in the result of the whole
  answer({ txID: TX_ID, raw_data: { contract: [call] }, ret: [{ contractRet: 'SUCCESS' }] }, { id: TX_ID, blockNumber: 7, receipt: { result: 'OUT_OF_ENERGY' } });
  assert.equal((await capabilityWith().getTransaction(TX_ID)).result, 'OUT_OF_ENERGY');
  answer({ txID: TX_ID, raw_data: { contract: [call] } }, { id: TX_ID, blockNumber: 7, result: 'FAILED' });
  assert.equal((await capabilityWith().getTransaction(TX_ID)).result, 'FAILED');
  // an amount of TRX above 2^53 SUN
  globalThis.fetch = async (url) => text(String(url).includes('gettransactioninfobyid') ? `{"id":"${TX_ID}","blockNumber":7}`
    : `{"txID":"${TX_ID}","raw_data":{"contract":[{"type":"TransferContract","parameter":{"value":{"amount":9007199254740993}}}]}}`);
  assert.equal(String((await capabilityWith().getTransaction(TX_ID)).raw.raw_data.contract[0].parameter.value.amount), '9007199254740993');
});

test('a rate limit that names the time to ask again at is waited out until then', async () => {
  let asked = 0;
  globalThis.fetch = async () => (asked++ === 0
    ? { ok: false, status: 429, statusText: 'Too Many Requests', headers: new Headers({ 'retry-after': new Date(Date.now() + 4000).toUTCString() }), text: async () => '' }
    : json({ address: A, balance: 1 }));
  const started = Date.now();
  await capabilityWith().getAccount(A);
  assert.equal(Date.now() - started >= 3000, true);
});

test('a V3 swap whose trial run ends in an error of the contract\'s own is not signed as one that delivers a great deal', async () => {
  const quote = { code: 0, message: 'ok', data: [{ amountOut: '1', amountOutRaw: '1000000', tokens: [TRX_PLACEHOLDER, NILE_WTRX, TOKEN], symbols: [], poolVersions: ['v2', 'v3'], poolFees: ['0', '3000', '0'] }] };
  const panic = '4e487b71' + (0x11).toString(16).padStart(64, '0'); // Panic(0x11), told as a result that went through
  for (const response of [{ constant_result: [panic], result: { result: true } }, { constant_result: [''], result: { result: true }, transaction: { ret: [{ contractRet: 'REVERT' }] } }]) {
    stubFetch({ routerUniversal: () => quote, simulated: () => ({ response }) });
    const wallet = fakeWallet();
    await assert.rejects(capabilityWith(wallet).swapV3({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '5000000' }), /would fail as things are .*the swap was not signed/);
    assert.equal(wallet.signed.length, 0);
  }
});

test('a transfer for co-signers is not created while a change of permissions has no known outcome', async () => {
  stubFetch({
    accountpermissionupdate: () => ({ txID: TX_ID, raw_data: { contract: [], expiration: Date.now() + 60_000 } }),
    broadcasttransaction: () => { throw new Error('socket hang up'); },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => ({}),
    '/wallet/createtransaction': () => { throw new Error('nothing is to be built'); },
  });
  const cap = capabilityWith();
  await assert.rejects(cap.setupMultisig({ cosigner_addresses: [B], threshold: 2 }), /The outcome is unknown/);
  await assert.rejects(cap.createMultisigTx({ to: B, amount_sun: 1 }), new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`));
});

test('a retry sent before the request told "it already happened" has its answer is told so too: its client has read nothing yet', async () => {
  let broadcastFails = true;
  let landed = false;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => { if (broadcastFails) throw new Error('socket hang up'); return { result: true, txid: TX_ID }; },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => (landed ? { id: TX_ID, blockNumber: 7 } : {}),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  landed = true;
  // a batch: its transfer is refused, and it goes on with another step before it answers
  let answer;
  const held = new Promise((resolve) => { answer = resolve; });
  const batch = runWithRequestSignal(undefined, async () => {
    const refusal = await cap.send({ to: B, amount: '1' }).catch((error) => error);
    await held;
    return refusal;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(cap.send({ to: B, amount: '1' }), /already happened — do not send it again/);
  assert.equal(wallet.signed.length, 1);
  answer();
  assert.match((await batch).message, /already happened — do not send it again/);
  // a call made after that was read goes ahead
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('a switch of account found by a call that waited, told to a client that cancelled, is told again to the next call', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  let confirm;
  let signed = 0;
  const cap = capabilityWith(fakeWallet({
    getAddress: async () => selected,
    // (the first is confirmed after a while; any other at once)
    signTransaction: (tx) => { signed++; return confirm ? { ...tx, signature: ['sig'] } : new Promise((resolve) => { confirm = () => resolve({ ...tx, signature: ['sig'] }); }); },
  }));
  const first = cap.send({ to: B, amount: '1' });
  const controller = new AbortController();
  // that refusal never reaches the client: it cancels before the answer
  const second = runWithRequestSignal(controller.signal, () => cap.send({ to: TOKEN, amount: '2' }).finally(() => controller.abort()));
  await new Promise((resolve) => setTimeout(resolve, 20));
  selected = B;
  confirm();
  await first;
  await assert.rejects(second, /while this call waited for an earlier transaction/);
  await assert.rejects(cap.send({ to: TOKEN, amount: '2' }), new RegExp(`changed from ${A} to ${B}`));
  assert.equal(signed, 1);
  await cap.send({ to: TOKEN, amount: '2' });
  assert.equal(signed, 2);
});

test('a failed allowance() or decimals(), however the node tells it, is not read as a value', async () => {
  for (const failure of [
    { result: { result: true }, constant_result: ['f'.repeat(64)], transaction: { ret: [{ contractRet: 'REVERT' }] } },
    { result: { result: true }, constant_result: ['12345678' + 'f'.repeat(64)] }, // a custom error's data
  ]) {
    const wallet = fakeWallet();
    stubFetch({
      routerUniversal: () => ({
        code: 0,
        message: 'ok',
        data: [{ amountOut: '1', amountOutRaw: '1000', tokens: [TOKEN, TRX_PLACEHOLDER], symbols: ['JST', 'TRX'], poolVersions: ['v2'] }],
      }),
      triggerconstantcontract: () => failure,
      '/v1/accounts/': (_, url) => ({ data: [{ address: accountIn(url), trc20: [{ [TOKEN]: '1000' }] }] }),
    });
    await assert.rejects(
      capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000' }),
      /Could not read the allowance/,
    );
    assert.equal(wallet.signed.length, 0, 'the approval must not be skipped and the swap signed');
    assert.equal((await capabilityWith(wallet).getTokens(B)).trc20[0].decimals, null);
  }
});

test('a multisig transfer is not created while a setup of permissions is still to be confirmed in TronLink', async () => {
  let confirm;
  let created = 0;
  stubFetch({ '/wallet/createtransaction': () => { created++; return rawTransfer(A, B, 1, 2, Date.now() + 60_000); }, accountpermissionupdate: unsigned, ...accepted });
  const cap = capabilityWith(fakeWallet({
    signTransaction: (tx) => new Promise((resolve) => { confirm = () => resolve({ ...tx, signature: ['sig'] }); }),
  }));
  const setup = cap.setupMultisig({ cosigner_addresses: [B], threshold: 2 });
  const draft = cap.createMultisigTx({ to: B, amount_sun: 1 }).catch((error) => error);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(created, 0, 'no transfer is created under the permissions being replaced');
  confirm();
  await setup;
  await draft;
  assert.equal(created <= 1, true);
});

test('a check for an NFT that ran out of time is no answer: asked again, not kept as "not an NFT"', async () => {
  const word = (hex) => hex.padStart(64, '0');
  const call = {
    type: 'TriggerSmartContract',
    parameter: { value: {
      owner_address: addressToHex(A),
      contract_address: addressToHex(TOKEN),
      data: '23b872dd' + word(addressToHex(A).slice(2)) + word(addressToHex(B).slice(2)) + word((240317n).toString(16)),
    } },
  };
  let up = false;
  stubFetch({
    gettransactionbyid: () => ({ txID: TX_ID, raw_data: { contract: [call] }, ret: [{ contractRet: 'SUCCESS' }] }),
    gettransactioninfobyid: () => ({}),
    triggerconstantcontract: () => (up
      ? { result: { result: true }, constant_result: [word('1')] }
      : { result: { result: true, message: 'CPU timeout for' }, transaction: { ret: [{ contractRet: 'OUT_OF_TIME' }] } }),
  });
  const cap = capabilityWith();
  let tx = await cap.getTransaction(TX_ID);
  assert.match(tx.note, /Could not check whether .* is an NFT/);
  up = true;
  tx = await cap.getTransaction(TX_ID);
  assert.deepEqual(tx.token_transfer, { token: TOKEN, from: A, to: B, token_id: '240317' });
});

test('a transfer whose call failed is not told as "the call succeeded", where only the transaction says it failed', async () => {
  const transferCall = 'a9059cbb' + addressToHex(B).slice(2).padStart(64, '0') + (100).toString(16).padStart(64, '0');
  const call = { type: 'TriggerSmartContract', parameter: { value: { owner_address: addressToHex(A), contract_address: addressToHex(TOKEN), data: transferCall } } };
  stubFetch({
    gettransactionbyid: () => ({ txID: TX_ID, raw_data: { contract: [call] }, ret: [{ contractRet: 'REVERT' }] }),
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 7 }),
    triggerconstantcontract: () => ({ constant_result: ['0'.repeat(64)] }),
  });
  const tx = await capabilityWith().getTransaction(TX_ID);
  assert.equal(tx.result, 'REVERT');
  assert.equal(tx.note, undefined);
});

test('a delegation above 2^53 SUN keeps its digits, and a cancelled query of delegations or tokens asks the node no more', async () => {
  const text = (body) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body });
  globalThis.fetch = async (url) => text(String(url).includes('accountindexv2') ? JSON.stringify({ toAccounts: [B] })
    : '{"delegatedResource":[{"frozen_balance_for_energy":9007199254740993}]}');
  const result = await capabilityWith().resource({ action: 'query', resource: 'ENERGY' });
  assert.equal(String(result.delegations[0].frozen_balance_for_energy), '9007199254740993');

  for (const query of [(cap) => cap.resource({ action: 'query' }), (cap) => cap.getTokens(A)]) {
    const controller = new AbortController();
    let lookups = 0;
    const each = () => { lookups++; controller.abort(); return { delegatedResource: [], constant_result: ['0'.repeat(63) + '6'] }; };
    stubFetch({
      getdelegatedresourceaccountindexv2: () => ({ toAccounts: [B, TOKEN, TRX_PLACEHOLDER] }),
      getdelegatedresourcev2: each,
      triggerconstantcontract: each,
      '/v1/accounts/': (_, url) => ({ data: [{ address: accountIn(url), trc20: [{ [B]: '1' }, { [TOKEN]: '1' }, { [TRX_PLACEHOLDER]: '1' }] }] }),
    });
    await assert.rejects(runWithRequestSignal(controller.signal, () => query(capabilityWith())), /Cancelled by the client/);
    assert.equal(lookups <= 3, true, `${lookups} lookups after the cancel`);
  }
});

test('a call sent before the request told of a switch of account has its answer is told of it too', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  await cap.getAddress();
  selected = B;
  const changed = new RegExp(`changed from ${A} to ${B}`);
  // a batch: its transfer is refused, and it goes on with another step before it answers
  let answer;
  const held = new Promise((resolve) => { answer = resolve; });
  const batch = runWithRequestSignal(undefined, async () => {
    const refusal = await cap.send({ to: TOKEN, amount: '1' }).catch((error) => error);
    await held;
    return refusal;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(cap.send({ to: TOKEN, amount: '1' }), changed);
  assert.equal(wallet.signed.length, 0);
  answer();
  assert.match((await batch).message, changed);
  await cap.send({ to: TOKEN, amount: '1' });
  assert.equal(wallet.signed.length, 1);
});

test('a retry whose request was made before "it already happened" was read is told so however late it gets to pay: held up at the wallet, or behind its batch\'s other steps', async () => {
  for (const heldUp of ['at the wallet', 'behind another step']) {
    let broadcastFails = true;
    let holdAddress;
    const wallet = fakeWallet({ getAddress: async () => { await holdAddress; return A; } });
    stubFetch({
      '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
      broadcasttransaction: () => { if (broadcastFails) throw new Error('socket hang up'); return { result: true, txid: TX_ID }; },
      gettransactionbyid: () => ({}),
      gettransactioninfobyid: () => (broadcastFails ? {} : { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' } }),
    });
    const cap = capabilityWith(wallet);
    await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
    broadcastFails = false;
    // the request that is told: a batch that goes on with another step before it answers
    let answer;
    const held = new Promise((resolve) => { answer = resolve; });
    const told = runWithRequestSignal(undefined, async () => {
      const refusal = await cap.send({ to: B, amount: '1' }).catch((error) => error);
      await held;
      return refusal;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // the retry, made meanwhile, gets to its transfer only after that answer was given
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    if (heldUp === 'at the wallet') holdAddress = gate;
    const retry = runWithRequestSignal(undefined, async () => {
      if (heldUp === 'behind another step') await gate;
      return cap.send({ to: B, amount: '1' });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer();
    assert.match((await told).message, /already happened — do not send it again/, heldUp);
    release();
    holdAddress = undefined;
    await assert.rejects(retry, /already happened — do not send it again/, heldUp);
    assert.equal(wallet.signed.length, 1, heldUp);
    // a request made after that was read goes ahead
    await runWithRequestSignal(undefined, () => cap.send({ to: B, amount: '1' }));
    assert.equal(wallet.signed.length, 2, heldUp);
  }
});

test('a transfer whose request was made before a switch of account was read is told of it however late it gets to pay; so is one sent with, or before the answer of, a connect call', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  await cap.getAddress();
  selected = B;
  const changed = new RegExp(`changed from ${A} to ${B}`);
  let answer;
  const held = new Promise((resolve) => { answer = resolve; });
  const told = runWithRequestSignal(undefined, async () => {
    const refusal = await cap.send({ to: TOKEN, amount: '1' }).catch((error) => error);
    await held;
    return refusal;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  // a batch made meanwhile: it reads something first, and gets to its transfer after that answer was given
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const batch = runWithRequestSignal(undefined, async () => { await gate; return cap.send({ to: TOKEN, amount: '1' }); });
  answer();
  assert.match((await told).message, changed);
  release();
  await assert.rejects(batch, changed);
  assert.equal(wallet.signed.length, 0);
  await runWithRequestSignal(undefined, () => cap.send({ to: TOKEN, amount: '1' }));
  assert.equal(wallet.signed.length, 1);

  // tl_wallet_connect tells another account, in a batch: its own later transfer was sent before that was read
  selected = A;
  await assert.rejects(runWithRequestSignal(undefined, async () => { cap.accountTold(A); return cap.send({ to: TOKEN, amount: '1' }); }), new RegExp(`changed from ${B} to ${A}`));
  await runWithRequestSignal(undefined, () => cap.send({ to: TOKEN, amount: '1' }));
  assert.equal(wallet.signed.length, 2);
  // …and a client that cancelled before the answer never read it: the next transfer is told
  selected = B;
  const controller = new AbortController();
  await runWithRequestSignal(controller.signal, async () => { cap.accountTold(B); controller.abort(); });
  await assert.rejects(runWithRequestSignal(undefined, () => cap.send({ to: TOKEN, amount: '1' })), new RegExp(`changed from ${A} to ${B}`));
  await runWithRequestSignal(undefined, () => cap.send({ to: TOKEN, amount: '1' }));
  assert.equal(wallet.signed.length, 3);
});

test('an unsettled transaction is not forgotten as expired on the word of a node that serves another chain meanwhile', async () => {
  let broadcastFails = true;
  let genesis = NILE_GENESIS;
  const wallet = fakeWallet();
  stubFetch({
    getblockbynum: () => ({ blockID: genesis }),
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => { if (broadcastFails) throw new Error('socket hang up'); return { result: true, txid: TX_ID }; },
    // the other chain knows nothing of it, and is past its expiration; the right one holds it
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => (genesis === NILE_GENESIS && !broadcastFails ? { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' } } : {}),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 61_001 } } }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  genesis = MAINNET_GENESIS;
  await assert.rejects(cap.send({ to: B, amount: '1' }), /serves mainnet, but this server is configured for nile/);
  genesis = NILE_GENESIS;
  await assert.rejects(cap.send({ to: B, amount: '1' }), /already happened — do not send it again/);
  assert.equal(wallet.signed.length, 1);
});

test('a receipt that leaves the call\'s outcome out is not read as success: the transaction itself is asked, as chain_get_tx does', async () => {
  let outcome = 'REVERT';
  stubFetch({
    triggersmartcontract: () => ({ result: { result: true }, transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } } }),
    triggerconstantcontract: () => ({ constant_result: ['0'.repeat(64)] }),
    ...accepted,
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 9, fee: 2_600_000, log: [transferLog(TOKEN, A, B, 1n)] }),
    gettransactionbyid: () => ({ txID: TX_ID, ret: [{ contractRet: outcome }] }),
  });
  const wallet = fakeWallet();
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN }), /included in block 9 but its contract call failed \(REVERT\)/);
  outcome = 'SUCCESS';
  assert.equal((await capabilityWith(fakeWallet()).send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN })).success, true);
  // the transaction cannot be read either: its outcome is not known, and is not reported as confirmed
  outcome = undefined;
  const unknown = await capabilityWith(fakeWallet()).send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
  assert.equal(unknown.status, 'pending');
});

test('a check for an NFT the node failed without saying the contract reverted is no answer; a revert is', async () => {
  const history = (cap) => cap.getHistory({ address: B }).then((result) => result.trc20_transfers[0]);
  let answer = { result: { result: true, message: 'CPU timeout for constant execution' }, transaction: { ret: [{ ret: 'FAILED' }] }, constant_result: [] };
  let asked = 0;
  stubFetch({
    'transactions/trc20': () => ({ data: [{ type: 'Transfer', value: '240317', token_info: { address: TOKEN } }], meta: {} }),
    '/transactions?': () => ({ data: [], meta: {} }),
    triggerconstantcontract: () => { asked++; return answer; },
  });
  const cap = capabilityWith();
  assert.match((await history(cap)).note, /Could not check whether this token is an NFT/);
  answer = { result: { result: true }, constant_result: ['1'.padStart(64, '0')] };
  assert.equal((await history(cap)).token_id, '240317');
  assert.equal(asked, 2);
  // a contract without supportsInterface reverts: that is its answer, and is kept
  for (const reverted of [
    { result: { result: true, message: Buffer.from('REVERT opcode executed').toString('hex') }, constant_result: [''] },
    { result: { result: true }, transaction: { ret: [{ contractRet: 'REVERT' }] }, constant_result: [''] },
  ]) {
    answer = reverted;
    asked = 0;
    const token = capabilityWith();
    assert.deepEqual([(await history(token)).value, (await history(token)).note, asked], ['240317', undefined, 1]);
  }
});

test('a history query the client cancelled stops asking: no further token is checked, no request is asked again after a rate limit', async () => {
  const tokens = [TOKEN, NILE_WTRX, A, B];
  let checks = 0;
  const controller = new AbortController();
  stubFetch({
    'transactions/trc20': () => ({ data: tokens.map((address) => ({ type: 'Transfer', value: '1', token_info: { address } })), meta: {} }),
    '/transactions?': () => ({ data: [], meta: {} }),
    triggerconstantcontract: () => { checks++; controller.abort(); return { constant_result: ['0'.repeat(64)] }; },
  });
  await assert.rejects(runWithRequestSignal(controller.signal, () => capabilityWith().getHistory({ address: B })), /Cancelled by the client/);
  assert.equal(checks, 1);

  let asked = 0;
  let askedBeforeCancel;
  const waiting = new AbortController();
  globalThis.fetch = async () => {
    asked++;
    setTimeout(() => { askedBeforeCancel ??= asked; waiting.abort(); }, 50);
    return { ok: false, status: 429, statusText: 'Too Many Requests', text: async () => '{"Error":"the query server is suspended for 0 s."}' };
  };
  await assert.rejects(runWithRequestSignal(waiting.signal, () => capabilityWith().getAccount(A)), /cancelled by the client while waiting to ask again/);
  assert.equal(asked, askedBeforeCancel);
});

test('a transaction for another account than the one a read answered with last is refused once, though it is the account of the transaction before', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  const call = (run) => runWithRequestSignal(undefined, run);
  await call(() => cap.getAddress());
  selected = B;
  assert.equal((await call(() => cap.getAddress())).address, B);
  // back on A: the client saw B's balance last
  selected = A;
  await assert.rejects(call(() => cap.send({ to: TOKEN, amount: '1' })), new RegExp(`changed from ${B} to ${A}`));
  assert.equal(wallet.signed.length, 0);
  await call(() => cap.send({ to: TOKEN, amount: '1' }));
  await call(() => cap.getAddress());
  await call(() => cap.send({ to: TOKEN, amount: '1' }));
  assert.equal(wallet.signed.length, 2);
  // a read the client cancelled showed it nothing
  selected = B;
  const controller = new AbortController();
  await runWithRequestSignal(controller.signal, async () => { await cap.getAddress(); controller.abort(); });
  selected = A;
  await call(() => cap.send({ to: TOKEN, amount: '1' }));
  assert.equal(wallet.signed.length, 3);
});

test('a cancelled connect call does not take back the account another call told since', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  await runWithRequestSignal(undefined, () => cap.getAddress());
  for (const cancelled of [true, false]) {
    selected = B;
    // an older batch connects to B and goes on; another call connects, and its answer (B) is read
    const controller = new AbortController();
    let end;
    const batch = runWithRequestSignal(controller.signal, async () => { cap.accountTold(B); await new Promise((resolve) => { end = resolve; }); });
    await runWithRequestSignal(undefined, async () => { cap.accountTold(B); });
    if (cancelled) controller.abort();
    end();
    await batch;
    selected = A;
    await assert.rejects(runWithRequestSignal(undefined, () => cap.send({ to: TOKEN, amount: '1' })), new RegExp(`changed from ${B} to ${A}`), `cancelled: ${cancelled}`);
    await runWithRequestSignal(undefined, () => cap.send({ to: TOKEN, amount: '1' }));
  }
  assert.equal(wallet.signed.length, 2);
});

test('a cancelled connect call does not take back what a read showed before it', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  await runWithRequestSignal(undefined, () => cap.getAddress());
  selected = B;
  // a read shows B; a connect call made beside it, which also found B, is cancelled
  await runWithRequestSignal(undefined, () => cap.getAddress());
  const controller = new AbortController();
  await runWithRequestSignal(controller.signal, async () => { cap.accountTold(B); controller.abort(); });
  selected = A;
  await assert.rejects(runWithRequestSignal(undefined, () => cap.send({ to: TOKEN, amount: '1' })), new RegExp(`changed from ${B} to ${A}`));
  assert.equal(wallet.signed.length, 0);
});

test('a lookup that answers neither a transaction nor {} does not let an unsettled transaction expire', async () => {
  for (const unavailable of [{ success: false, error: 'Transaction history temporarily unavailable' }, { Error: 'unavailable' }, []]) {
    let broadcastFails = true;
    let lookups = unavailable;
    const wallet = fakeWallet();
    stubFetch({
      '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
      broadcasttransaction: () => {
        if (broadcastFails) throw new Error('socket hang up');
        return { result: true, txid: TX_ID };
      },
      gettransactionbyid: () => lookups,
      gettransactioninfobyid: () => lookups,
      '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 61_001 } } }),
    });
    const cap = capabilityWith(wallet);
    await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
    broadcastFails = false;
    await assert.rejects(cap.send({ to: B, amount: '1' }), /Could not check transaction /);
    assert.equal(wallet.signed.length, 1);
    // the node says it has none, past the expiration: sent again
    lookups = {};
    await cap.send({ to: B, amount: '1' });
    assert.equal(wallet.signed.length, 2);
  }
  // the receipt lookup answers oddly, the other one {}: that is no answer either
  let broadcastFails = true;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => ({ success: false, error: 'Transaction history temporarily unavailable' }),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 61_001 } } }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  await assert.rejects(cap.send({ to: B, amount: '1' }), /Could not check transaction .*(did not say it has none|returned no usable answer)/);
  assert.equal(wallet.signed.length, 1);
});

test('the account shown in a batch, or by calls the client cancelled, is not one the client saw', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  const call = (run, signal) => runWithRequestSignal(signal, run);
  await call(() => cap.getAddress());
  selected = B;
  await call(() => cap.getAddress());
  // back on A: a batch reads A's balance, then sends — the client has seen B last
  selected = A;
  await assert.rejects(call(async () => { await cap.getAddress(); return cap.send({ to: TOKEN, amount: '1' }); }), new RegExp(`changed from ${B} to ${A}`));
  await call(() => cap.send({ to: TOKEN, amount: '1' }));
  assert.equal(wallet.signed.length, 1);
  // two connect calls to B, both cancelled: the client last saw A
  selected = B;
  for (let i = 0; i < 2; i++) {
    const controller = new AbortController();
    await call(async () => { cap.accountTold(B); controller.abort(); }, controller.signal);
  }
  await assert.rejects(call(() => cap.send({ to: TOKEN, amount: '1' })), new RegExp(`changed from ${A} to ${B}`));
  assert.equal(wallet.signed.length, 1);
});

test('a batch acts for the account its earlier steps were told of, on a first call as on later ones', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const call = (run) => runWithRequestSignal(undefined, run);
  // the first call of all reads A, and the account changes before it sends
  let cap = capabilityWith(wallet);
  await assert.rejects(call(async () => { await cap.getAccount(); selected = B; return cap.send({ to: TOKEN, amount: '1' }); }), new RegExp(`changed from ${A} to ${B}`));
  // two transfers in one batch, with a switch between them
  cap = capabilityWith(wallet);
  selected = A;
  await assert.rejects(call(async () => { await cap.send({ to: TOKEN, amount: '1' }); selected = B; return cap.send({ to: TOKEN, amount: '2' }); }), new RegExp(`changed from ${A} to ${B}`));
  assert.equal(wallet.signed.length, 1);
  // a batch that read B, with A selected again when it sends
  selected = B;
  await assert.rejects(call(async () => { await cap.getAccount(); selected = A; return cap.send({ to: TOKEN, amount: '1' }); }), new RegExp(`changed from ${B} to ${A}`));
  // …and one that stays on its account goes ahead
  await call(async () => { await cap.getAccount(); return cap.send({ to: TOKEN, amount: '1' }); });
  assert.equal(wallet.signed.length, 2);
});

test('the account a call acted for is not forgotten however many reads follow', async () => {
  stubFetch({ '/wallet/createtransaction': () => unsigned(), ...accepted });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  const call = (run) => runWithRequestSignal(undefined, run);
  await call(() => cap.send({ to: TOKEN, amount: '1' }));
  for (let i = 0; i < 1500; i++) {
    selected = i % 2 ? A : B;
    await call(() => cap.getAddress());
  }
  selected = B;
  await call(() => cap.getAddress());
  await assert.rejects(call(() => cap.send({ to: TOKEN, amount: '1' })), new RegExp(`changed from ${A} to ${B}`));
  assert.equal(wallet.signed.length, 1);
  // …nor what a request made long before them, still waiting, had been shown
  selected = A;
  await call(async () => cap.accountTold(A));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const waiting = call(async () => { await gate; return cap.send({ to: TOKEN, amount: '1' }); });
  // (the client confirms B meanwhile, in another call)
  selected = B;
  await call(async () => cap.accountTold(B));
  for (let i = 0; i < 1500; i++) {
    selected = i % 2 ? A : B;
    await call(() => cap.getAddress());
  }
  selected = B;
  release();
  await assert.rejects(waiting, new RegExp(`changed from ${A} to ${B}`));
  assert.equal(wallet.signed.length, 1);
});

test('a broadcast answered by a gateway, not by a node that refused it, has an unknown outcome: the retry checks it first', async () => {
  for (const answer of [{ code: 'GATEWAY_TIMEOUT', message: 'upstream response timed out' }, { Error: 'upstream response timed out' }]) {
    let lookups = {};
    stubFetch({
      '/wallet/createtransaction': () => unsigned(),
      broadcasttransaction: () => answer,
      gettransactionbyid: () => lookups,
      gettransactioninfobyid: () => lookups,
    });
    const wallet = fakeWallet();
    const cap = capabilityWith(wallet);
    await assert.rejects(cap.send({ to: B, amount: '1' }), /^Error: The outcome is unknown \(the answer to the broadcast \(.*upstream response timed out\) is not one of a node that refused it\)/);
    // it landed meanwhile: the retry is told so, and sends nothing
    lookups = undefined;
    stubFetch({
      '/wallet/createtransaction': () => unsigned(),
      broadcasttransaction: () => answer,
      gettransactionbyid: (body) => ({ txID: body.value }),
      gettransactioninfobyid: (body) => ({ id: body.value, blockNumber: 3 }),
    });
    await assert.rejects(cap.send({ to: B, amount: '1' }), /already happened — do not send it again/);
    assert.equal(wallet.signed.length, 1);
  }
  // a node's own refusal: nothing was sent
  stubFetch({ '/wallet/createtransaction': () => unsigned(), broadcasttransaction: () => ({ code: 'SIGERROR', message: 'bad signature' }), gettransactionbyid: () => ({}), gettransactioninfobyid: () => ({}) });
  await assert.rejects(capabilityWith(fakeWallet()).send({ to: B, amount: '1' }), /bad signature \(transaction .* was not broadcast\)/);
});

test('a receipt with an entry that is no event among its events is read for the ones it has', async () => {
  const { result } = await sendTrc20With({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [null, { topics: null }, transferLog(TOKEN, A, B, 100n)] }, 1, '100');
  assert.equal(result.message, `Sent 100 TRC20(${TOKEN}) to ${B}, from account ${A}. Its block is not final yet (about a minute): should its outcome change, a later transaction tells it, and so does chain_get_tx`);
});

test('a contract call whose outcome neither record tells yet is not told as succeeded', async () => {
  const call = { type: 'TriggerSmartContract', parameter: { value: { contract_address: '41' + '11'.repeat(20), owner_address: '41' + '22'.repeat(20), data: 'a9059cbb' + '0'.repeat(128) } } };
  stubFetch({ gettransactionbyid: () => ({ txID: TX_ID, raw_data: { contract: [call] } }), gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 18 }) });
  const told = await capabilityWith(fakeWallet()).getTransaction(TX_ID);
  assert.equal(told.result, undefined);
  assert.match(told.note, /not recorded yet: ask again/);
  assert.equal(told.token_transfer, undefined);
});

test('an account answered for another address than the one asked for tells nothing', async () => {
  stubFetch({ '/wallet/getaccount': () => ({ address: B, balance: 12_300_000 }), getaccountresource: () => ({}), '/wallet/createtransaction': () => unsigned(), ...accepted });
  const wallet = fakeWallet();
  await assert.rejects(capabilityWith(wallet).getAccount(A), new RegExp(`answered for another account \\(${B}\\) than the one asked for \\(${A}\\)`));
  // nor is a transfer checked against it
  await assert.rejects(capabilityWith(wallet).send({ to: TOKEN, amount: '1' }), /answered for another account/);
  assert.equal(wallet.signed.length, 0);
});

test('a node that answers a query with an error or a list tells no balance and no missing transaction', async () => {
  for (const unavailable of [{ success: false, error: 'temporarily unavailable' }, []]) {
    stubFetch({ getaccount: () => unavailable, gettransactionbyid: () => unavailable, gettransactioninfobyid: () => unavailable });
    const cap = capabilityWith(fakeWallet());
    await assert.rejects(cap.getAccount(A), /returned no usable answer/);
    await assert.rejects(cap.getTransaction(TX_ID), /returned no usable answer/);
  }
  // only {} from both says a transaction is not on-chain
  stubFetch({ gettransactionbyid: () => ({}), gettransactioninfobyid: () => ({ message: 'busy' }) });
  await assert.rejects(capabilityWith(fakeWallet()).getTransaction(TX_ID), /nor said it has none/);
});

test('a contract call is failed when its receipt or the transaction itself says so', async () => {
  let ret = 'REVERT';
  stubFetch({
    triggersmartcontract: () => ({ result: { result: true }, transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } } }),
    triggerconstantcontract: () => ({ constant_result: ['0'.repeat(64)] }),
    ...accepted,
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 9, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B, 1n)] }),
    gettransactionbyid: () => ({ txID: TX_ID, ret: [{ contractRet: ret }] }),
  });
  const send = () => capabilityWith(fakeWallet()).send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
  await assert.rejects(send(), /included in block 9 but its contract call failed \(REVERT\)/);
  // the transaction cannot be read: the receipt tells it
  ret = undefined;
  assert.equal((await send()).status, 'confirmed');
});

test('an earlier contract call in a block whose outcome cannot be read is checked again, not told to have happened', async () => {
  let broadcastFails = true;
  let ret;
  const wallet = fakeWallet();
  stubFetch({
    triggersmartcontract: () => ({ result: { result: true }, transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } } }),
    triggerconstantcontract: () => ({ constant_result: ['f'.repeat(64)] }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    gettransactioninfobyid: () => (broadcastFails ? {} : { id: TX_ID, blockNumber: 7 }),
    gettransactionbyid: () => (ret ? { txID: TX_ID, ret: [{ contractRet: ret }] } : {}),
  });
  const cap = capabilityWith(wallet);
  const send = () => cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
  await assert.rejects(send(), /The outcome is unknown/);
  broadcastFails = false;
  const unknown = await send().catch((err) => err.message);
  assert.match(unknown, /Could not check transaction .*leaves out whether its contract call succeeded/);
  assert.doesNotMatch(unknown, /already happened/);
  ret = 'REVERT';
  await assert.rejects(send(), /contract call failed, so it did not happen/);
  assert.equal(wallet.signed.length, 1);
});

test('a read or a transfer that failed showed the client no account', async () => {
  let failing = false;
  stubFetch({
    '/wallet/createtransaction': () => { if (failing) throw new Error('node unavailable'); return unsigned(); },
    '/wallet/getaccount': (body) => { if (failing) throw new Error('node unavailable'); return { address: body.address, balance: 5_000_000 }; },
    getaccountresource: () => ({}),
    ...accepted,
  });
  let selected = A;
  const wallet = fakeWallet({ getAddress: async () => selected });
  const cap = capabilityWith(wallet);
  const call = (run) => runWithRequestSignal(undefined, run);
  await call(() => cap.getAddress());
  selected = B;
  await call(() => cap.getAddress());
  // back on A: a balance read and a transfer fail, naming no account — the client saw B last
  selected = A;
  failing = true;
  await assert.rejects(call(() => cap.getAccount()), /node unavailable/);
  await assert.rejects(call(() => cap.send({ to: TOKEN, amount: '1' })), new RegExp(`changed from ${B} to ${A}`));
  // (that refusal named A: the next one fails on the node, and still names none)
  await assert.rejects(call(() => cap.send({ to: TOKEN, amount: '1' })), /node unavailable/);
  selected = B;
  failing = false;
  await assert.rejects(call(() => cap.send({ to: TOKEN, amount: '1' })), new RegExp(`changed from ${A} to ${B}`));
  assert.equal(wallet.signed.length, 0);
  // a first transfer that failed named no account either: the next one, after a switch, is not refused
  const fresh = capabilityWith(wallet);
  selected = A;
  failing = true;
  await assert.rejects(call(() => fresh.send({ to: TOKEN, amount: '1' })), /node unavailable/);
  selected = B;
  failing = false;
  await call(() => fresh.send({ to: TOKEN, amount: '1' }));
  assert.equal(wallet.signed.length, 1);
});

test('a contract call whose records still say DEFAULT, the value before it has run, has not failed: it stays open', async () => {
  let ran = false;
  const wallet = fakeWallet();
  const outcome = () => (ran ? 'SUCCESS' : 'DEFAULT');
  stubFetch({
    '/wallet/triggersmartcontract': () => ({ result: { result: true }, transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } } }),
    '/wallet/broadcasttransaction': () => ({ result: true, txid: TX_ID }),
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 7, receipt: { result: outcome() }, ...(ran ? { log: [transferLog(TOKEN, A, B)] } : {}) }),
    gettransactionbyid: () => ({ txID: TX_ID, raw_data: { contract: [{ type: 'TriggerSmartContract', parameter: { value: {} } }] }, ret: [{ contractRet: outcome() }] }),
  });
  const cap = capabilityWith(wallet);
  const send = () => cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
  const first = await send();
  assert.equal(first.status, 'pending');
  for (let i = 0; i < 2; i++) await assert.rejects(send(), /Could not check transaction .* leaves out whether its contract call succeeded/);
  const looked = await cap.getTransaction(TX_ID);
  assert.equal(looked.result, undefined);
  assert.match(looked.note, /not recorded yet/);
  ran = true;
  await assert.rejects(send(), /already happened — do not send it again/);
  assert.equal(wallet.signed.length, 1);
});

test('an expired transaction the record of final blocks holds is not forgotten, and chain_get_tx finds it there', async () => {
  let broadcastFails = true;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    // (a node that lags: neither of its lookups knows it)
    '/wallet/gettransactionbyid': () => ({}),
    '/walletsolidity/gettransactionbyid': () => ({ txID: TX_ID, raw_data: { contract: [{ type: 'TransferContract' }] }, ret: [{ contractRet: 'SUCCESS' }] }),
    gettransactioninfobyid: () => ({}),
    '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 120_000 } } }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  const looked = await cap.getTransaction(TX_ID);
  assert.equal(looked.found, true);
  assert.equal(looked.result, 'SUCCESS');
  await assert.rejects(cap.send({ to: B, amount: '1' }), new RegExp(`Transaction ${TX_ID}, sent earlier without a known outcome, is on-chain`));
  assert.equal(wallet.signed.length, 1);
});

test('a token list TronGrid gives for another account is not told as the one asked for', async () => {
  stubFetch({ '/v1/accounts/': () => ({ data: [{ address: addressToHex(B), trc20: [{ [TOKEN]: '250' }] }] }) });
  await assert.rejects(capabilityWith().getTokens(A), new RegExp(`answered for another account \\(${addressToHex(B)}\\) than the one asked for \\(${A}\\)`));
  stubFetch({ '/v1/accounts/': (_, url) => ({ data: [{ address: addressToHex(accountIn(url)), trc20: [{ [TOKEN]: '10' }] }] }) });
  assert.equal((await capabilityWith().getTokens(A)).trc20.length, 1);
});

test('a history fingerprint pages only the account it was given for', async () => {
  stubFetch({
    'transactions/trc20': () => ({ data: [], meta: { fingerprint: 'T2' } }),
    '/transactions?': () => ({ data: [{ txID: 'tx-1' }], meta: { fingerprint: 'X2' } }),
  });
  const cap = capabilityWith();
  const first = await cap.getHistory({ address: A, limit: 1 });
  await assert.rejects(cap.getHistory({ address: B, limit: 1, fingerprint: first.fingerprint }), new RegExp(`pages the history of ${A}, not of ${B}`));
  assert.deepEqual((await cap.getHistory({ address: A, limit: 1, fingerprint: first.fingerprint })).transactions, [{ txID: 'tx-1' }]);
});

test('an earlier transaction is judged by the record of final blocks, which chain_get_tx tells too, not by the latest blocks', async () => {
  for (const [live, final, expected, received] of [
    // the latest blocks tell a failure, the final ones the transfer: it happened
    [{ receipt: { result: 'REVERT' } }, { receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] }, /\(the recipient received 1\)\. .*already happened — do not send it again/, '1'],
    // …and the other way round: it did not
    [{ receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] }, { receipt: { result: 'REVERT' } }, /its contract call failed, so it did not happen/, '0'],
  ]) {
    let landed = false;
    let settled = false;
    const giveUp = new AbortController();
    const wallet = fakeWallet();
    const record = (info, ret) => ({ id: TX_ID, blockNumber: 7, ...info, ret });
    stubFetch({
      '/wallet/triggersmartcontract': () => ({ result: { result: true }, transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } } }),
      '/wallet/broadcasttransaction': () => { throw new Error('socket hang up'); },
      '/wallet/gettransactioninfobyid': () => { if (landed) giveUp.abort(); return landed ? record(live) : {}; },
      '/walletsolidity/gettransactioninfobyid': () => (settled ? record(final) : {}),
      '/wallet/gettransactionbyid': () => (landed ? { txID: TX_ID, raw_data: { contract: [{ type: 'TriggerSmartContract', parameter: { value: { owner_address: addressToHex(A), contract_address: addressToHex(TOKEN), data: 'a9059cbb' + addressToHex(B).slice(2).padStart(64, '0') + '1'.padStart(64, '0') } } }] }, ret: [{ contractRet: live.receipt.result }] } : {}),
      '/walletsolidity/gettransactionbyid': () => (settled ? { txID: TX_ID, raw_data: { contract: [{ type: 'TriggerSmartContract', parameter: { value: { owner_address: addressToHex(A), contract_address: addressToHex(TOKEN), data: 'a9059cbb' + addressToHex(B).slice(2).padStart(64, '0') + '1'.padStart(64, '0') } } }] }, ret: [{ contractRet: final.receipt.result }] } : {}),
      '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
    });
    const cap = capabilityWith(wallet);
    const send = () => cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
    await assert.rejects(send(), /The outcome is unknown/);
    landed = true;
    // (waited for until final: refused, as the client gives up meanwhile)
    await assert.rejects(runWithRequestSignal(giveUp.signal, send), /is in block 7, which is not final yet/);
    const early = await cap.getTransaction(TX_ID);
    assert.equal(early.final, false);
    assert.match(early.note, /not final yet/);
    settled = true;
    const told = await cap.getTransaction(TX_ID);
    assert.equal(told.final, true);
    assert.equal(told.token_transfer.received, received);
    await assert.rejects(send(), expected);
    assert.equal(wallet.signed.length, 1);
  }
});

test('an earlier transaction counts as expired only once the final blocks are past its expiration, and not while their record holds it', async () => {
  for (const finalReceipt of [false, true]) {
    let finalTime = 500;
    let broadcastFails = true;
    const wallet = fakeWallet();
    stubFetch({
      '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
      broadcasttransaction: () => {
        if (broadcastFails) throw new Error('socket hang up');
        return { result: true, txid: TX_ID };
      },
      gettransactionbyid: () => ({}),
      '/wallet/gettransactioninfobyid': () => ({}),
      // (a final record whose receipt lookup knows it, though its transaction lookup does not)
      '/walletsolidity/gettransactioninfobyid': () => (finalReceipt ? { id: TX_ID, blockNumber: 7 } : {}),
      // the latest blocks are long past its expiration
      '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 1_000_000 } } }),
      '/walletsolidity/getblock': () => ({ block_header: { raw_data: { timestamp: finalTime } } }),
    });
    const cap = capabilityWith(wallet);
    await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
    broadcastFails = false;
    if (finalReceipt) {
      await assert.rejects(cap.send({ to: B, amount: '1' }), /is now on-chain in block 7\. .*already happened/);
      assert.equal(wallet.signed.length, 1);
      continue;
    }
    await assert.rejects(cap.send({ to: B, amount: '1' }), new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`));
    finalTime = 61_001;
    await cap.send({ to: B, amount: '1' });
    assert.equal(wallet.signed.length, 2);
  }
});

test('a history fingerprint of an earlier version, which named no account, is refused as such', async () => {
  const earlier = 'tl1:' + Buffer.from(JSON.stringify({ tx: 'page-two', trc20: null })).toString('base64url');
  await assert.rejects(capabilityWith().getHistory({ address: A, fingerprint: earlier }), /returned by an earlier version of this server and no longer pages: ask again without a fingerprint, from the first page/);
});

const SCAN = (() => {
  // (made on block 0x10005, of hash …1122334455667788…; it expires at 1000, the final blocks run to 0x10010)
  const made = 0x10005;
  const blockId = (num, hash = '1122334455667788') => num.toString(16).padStart(16, '0') + hash + '0'.repeat(32);
  const held = { txID: TX_ID, raw_data_hex: '0a02abab', signature: ['5151'], ret: [{ contractRet: 'SUCCESS' }] };
  const other = { txID: txIdOf('0a02cdcd'), raw_data_hex: '0a02cdcd', signature: [], ret: [{ contractRet: 'SUCCESS' }] };
  const onChain = /is on-chain in final block 65543\. This transaction was not started: if it repeats that one, it already happened/;
  const check = async (cases) => {
  for (const [holding, madeOn, expected, { late = 0, given = (txs) => txs, heads = [0x10010], liveBody = false, liveDown = false, liveStuck = false, misnamed = false, noRoot = false } = {}] of cases) {
    let broadcastFails = true;
    const ranges = [];
    const wallet = fakeWallet();
    let reads = 0;
    const head = () => heads[Math.min(reads++, heads.length - 1)] + late;
    const header = (num) => ({ number: num, timestamp: num < 0x1000a ? 900 : 2000 });
    stubFetch({
      '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000, ref_block_bytes: '0005', ref_block_hash: '1122334455667788' } }),
      broadcasttransaction: () => {
        if (broadcastFails) throw new Error('socket hang up');
        return { result: true, txid: TX_ID };
      },
      '/wallet/gettransactionbyid': () => (liveBody && !broadcastFails ? { txID: TX_ID } : {}),
      '/walletsolidity/gettransactionbyid': () => ({}),
      '/wallet/gettransactioninfobyid': () => { if (liveDown && !broadcastFails) throw new Error('503: service unavailable'); return liveStuck && !broadcastFails ? { id: TX_ID, blockNumber: 0x10007 } : {}; },
      '/walletsolidity/gettransactioninfobyid': () => ({}),
      '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 1_000_000 } } }),
      getblockbynum: (body) => (body.num === 0 ? { blockID: NILE_GENESIS } : madeOn === '' ? {} : { blockID: blockId(body.num, madeOn), block_header: { raw_data: header(body.num) } }),
      '/walletsolidity/getblockbylimitnext': (body) => {
        ranges.push([body.startNum, body.endNum]);
        return { block: Array.from({ length: body.endNum - body.startNum }, (_, i) => body.startNum + i).reverse().map((num) => {
          const transactions = num === holding ? (misnamed ? [{ ...other, txID: TX_ID }] : [other, held]) : num === 0x10006 ? [other] : [];
          return {
            blockID: blockId(num),
            block_header: { raw_data: { ...header(num), ...(noRoot && !transactions.length ? {} : { txTrieRoot: transactionsRoot(transactions) }) } },
            ...(transactions.length && given(transactions) ? { transactions: given(transactions) } : {}),
          };
        }) };
      },
      // (listed after the range of blocks, whose path holds this one's)
      '/walletsolidity/getblock': () => { const number = head(); return { blockID: blockId(number), block_header: { raw_data: { number, timestamp: 1_000_000 + late * 3000 - (0x10010 - number) * 3000 } } }; },
    });
    const cap = capabilityWith(wallet);
    await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
    broadcastFails = false;
    reads = 0;
    if (expected) {
      await assert.rejects(cap.send({ to: B, amount: '1' }), expected);
      assert.equal(wallet.signed.length, 1);
      if (expected !== onChain && !String(expected).includes('final block 65543\\. ')) continue;
    }
    await cap.send({ to: B, amount: '1' });
    assert.equal(wallet.signed.length, 2);
    // looked through once, from the block after the one it was made on, up to the first past its expiration
    if (madeOn === undefined && !late && !expected) assert.deepEqual(ranges, [[made + 1, 0x10011]]);
  }
  };
  return { check, onChain, held };
})();

test('an earlier transaction past its expiration that no lookup finds by its id is looked for in the final blocks it could be in', async () => {
  const { onChain } = SCAN;
  await SCAN.check([
    [0x10007, undefined, onChain],
    // …looked for days later, when later blocks end in the same two bytes
    [0x10007, undefined, /is on-chain in final block 65543\. /, { late: 86_400 }],
    // in none of them: it expired without landing — nor in one past its expiration, which takes no such transaction in
    [0x1000f, undefined, null],
    // …though the latest blocks of some node still hold it: a block dropped since
    [0x1000f, undefined, null, { liveBody: true }],
    // …or their record cannot be read: the final blocks tell it alone
    [0x1000f, undefined, null, { liveDown: true }],
    // …or a node, stuck or on a fork dropped since, still tells it in a block: not waited on for good
    [0x1000f, undefined, null, { liveStuck: true }],
    // a block that names it among its transactions, though none of them is it (told by what each holds, not the id given)
    [0x10007, undefined, null, { misnamed: true }],
    // made on another block of that number: valid on another chain only
    [0x10007, 'ffffffffffffffff', null],
  ]);
});

test('final blocks looked through for an earlier transaction prove it is in none of them only if every one was read whole, up to past its expiration', async () => {
  const { onChain, held } = SCAN;
  await SCAN.check([
    // the block it was made on cannot be read: nothing is settled
    [0x10007, '', /Could not check transaction .*: could not read final block 65541, the one/],
    // blocks given without their transactions (or some of them) prove nothing
    [0x10007, undefined, /final block 65542, which .* could be in, was given without all of its transactions/, { given: () => undefined }],
    // …such as the one looked for, left out of the block that holds it
    [0x10007, undefined, /final block 65543, which .* could be in, was given without all of its transactions/, { given: (txs) => txs.filter((tx) => tx !== held) }],
    // the latest final block that told it expired is the one looked up to: another read may reach a node behind it
    [0x10007, undefined, onChain, { heads: [0x10010, 0x10006] }],
    // final blocks that stop short of its expiration prove nothing
    [0x10007, undefined, /the final blocks read \(up to 65542\) do not reach past the expiration/, { heads: [0x10006] }],
    // nor does a block whose header leaves out the root of its transactions (an empty one names the zero hash)
    [0x1000f, undefined, /final block 65543, which .* could be in, was given without all of its transactions/, { noRoot: true }],
  ]);
});

test('the final blocks looked through for an earlier transaction are not read on once its request is cancelled', async () => {
  const blockId = (num) => num.toString(16).padStart(16, '0') + '1122334455667788' + '0'.repeat(32);
  let broadcastFails = true;
  const ranges = [];
  const giveUp = new AbortController();
  const wallet = fakeWallet();
  // (made on block 0x10005; the final blocks reach past its expiration only some 300 blocks on)
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000, ref_block_bytes: '0005', ref_block_hash: '1122334455667788' } }),
    broadcasttransaction: () => { if (broadcastFails) throw new Error('socket hang up'); return { result: true, txid: TX_ID }; },
    gettransactionbyid: () => ({}),
    gettransactioninfobyid: () => ({}),
    getblockbynum: (body) => (body.num === 0 ? { blockID: NILE_GENESIS } : { blockID: blockId(body.num), block_header: { raw_data: { number: body.num, timestamp: 0 } } }),
    '/walletsolidity/getblockbylimitnext': (body) => {
      ranges.push(body.startNum);
      giveUp.abort(); // the client gives up while the first range is read
      return { block: Array.from({ length: body.endNum - body.startNum }, (_, i) => ({ blockID: blockId(body.startNum + i), block_header: { raw_data: { number: body.startNum + i, timestamp: body.startNum + i > 0x10130 ? 2000 : 900, txTrieRoot: '0'.repeat(64) } } })) };
    },
    '/walletsolidity/getblock': () => ({ blockID: blockId(0x10140), block_header: { raw_data: { number: 0x10140, timestamp: 1_000_000 } } }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  await assert.rejects(runWithRequestSignal(giveUp.signal, () => cap.send({ to: B, amount: '1' })), /cancelled while the final blocks were looked through/);
  assert.deepEqual(ranges, [0x10006]);
  assert.equal(wallet.signed.length, 1);
});

test('a token transfer told from a block not final yet is checked again by the next transaction, which tells it if it changed', async () => {
  const transferTo = (to, amount) => ({ type: 'TriggerSmartContract', parameter: { value: { owner_address: addressToHex(A), contract_address: addressToHex(TOKEN), data: 'a9059cbb' + addressToHex(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0') } } });
  for (const [live, final, first, next] of [
    // told failed; final, it happened: its retry is refused
    [{ receipt: { result: 'REVERT' } }, { receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] },
      /^The outcome is unknown|contract call failed \(REVERT\).*That block is not final yet/, /What its reply told has changed: .*\(the recipient received 1\)\. .*already happened — do not send it again/],
    // told sent; final, it failed
    [{ receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] }, { receipt: { result: 'REVERT' } },
      null, /What its reply told has changed: .*but its contract call failed, so it did not happen/],
    // told sent, and so it stays: the next one goes ahead
    [{ receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] }, { receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] }, null, null],
    // told failed, and so it stays: its retry goes ahead
    [{ receipt: { result: 'REVERT' } }, { receipt: { result: 'REVERT' } }, /contract call failed/, null],
  ]) {
    let settled = false;
    let sent = 0;
    const wallet = fakeWallet();
    stubFetch({
      '/wallet/triggersmartcontract': () => ({ result: { result: true }, transaction: { txID: TX_ID, raw_data: { contract: [], expiration: 1000 } } }),
      '/wallet/broadcasttransaction': () => { sent++; return { result: true, txid: TX_ID }; },
      '/wallet/gettransactioninfobyid': () => ({ id: TX_ID, blockNumber: 7, ...live }),
      '/wallet/gettransactionbyid': () => ({ txID: TX_ID, raw_data: { contract: [transferTo(B, 1n)] }, ret: [{ contractRet: live.receipt.result }] }),
      '/walletsolidity/gettransactioninfobyid': () => (settled ? { id: TX_ID, blockNumber: 7, ...final } : {}),
      '/walletsolidity/gettransactionbyid': () => (settled ? { txID: TX_ID, raw_data: { contract: [transferTo(B, 1n)] }, ret: [{ contractRet: final.receipt.result }] } : {}),
    });
    const cap = capabilityWith(wallet);
    const send = () => cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
    if (first) await assert.rejects(send(), first);
    else assert.match((await send()).message, /^Sent 1 .*Its block is not final yet/);
    settled = true;
    if (next) {
      await assert.rejects(send(), next);
      assert.equal(sent, 1);
    }
    await send().catch(() => {});
    assert.equal(sent, 2);
  }
});

test('a transfer told as sent from a block not final yet does not hold up the next one; told as failed, it does', async () => {
  const transferTo = { type: 'TriggerSmartContract', parameter: { value: { owner_address: addressToHex(A), contract_address: addressToHex(TOKEN), data: 'a9059cbb' + addressToHex(B).slice(2).padStart(64, '0') + '1'.padStart(64, '0') } } };
  for (const result of ['SUCCESS', 'REVERT']) {
    let settled = false;
    let built = 0;
    let retrying = false;
    const giveUp = new AbortController();
    const wallet = fakeWallet();
    const ids = [TX_ID, txIdOf('0a02cdcd')];
    stubFetch({
      '/wallet/triggersmartcontract': () => ({ result: { result: true }, transaction: { txID: ids[built++] ?? ids[1], raw_data: { contract: [], expiration: Date.now() + 60_000 } } }),
      '/wallet/broadcasttransaction': (body) => ({ result: true, txid: body.txID }),
      '/wallet/gettransactioninfobyid': (body) => {
        if (retrying) giveUp.abort();
        return { id: body.value, blockNumber: 7, receipt: { result: body.value === TX_ID ? result : 'SUCCESS' }, log: body.value === TX_ID && result === 'REVERT' ? [] : [transferLog(TOKEN, A, B)] };
      },
      '/wallet/gettransactionbyid': (body) => ({ txID: body.value, raw_data: { contract: [transferTo] }, ret: [{ contractRet: body.value === TX_ID ? result : 'SUCCESS' }] }),
      // the first one's block is not final yet; then it is, and it failed
      '/walletsolidity/gettransactioninfobyid': (body) => (settled && body.value === TX_ID ? { id: TX_ID, blockNumber: 7, receipt: { result: 'REVERT' } } : {}),
      '/walletsolidity/gettransactionbyid': (body) => (settled && body.value === TX_ID ? { txID: TX_ID, raw_data: { contract: [transferTo] }, ret: [{ contractRet: 'REVERT' }] } : {}),
      '/walletsolidity/getblock': () => ({ block_header: { raw_data: { number: 7, timestamp: Date.now() - 60_000 } } }),
    });
    const cap = capabilityWith(wallet);
    const send = () => cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
    if (result === 'SUCCESS') {
      await send();
      // the next one goes ahead at once, as in a batch: nothing is retried
      const started = Date.now();
      await send();
      assert.ok(Date.now() - started < 2000);
      assert.equal(wallet.signed.length, 2);
      // once final, it failed: a later call is told so, once
      settled = true;
      await assert.rejects(send(), new RegExp(`What its reply told has changed: transaction ${TX_ID}, .*but its contract call failed, so it did not happen`));
      await send();
      assert.equal(wallet.signed.length, 3);
    } else {
      await assert.rejects(send(), /contract call failed \(REVERT\).*That block is not final yet/);
      // its retry waits for that block to be final (given up here), and sends nothing
      retrying = true;
      await assert.rejects(runWithRequestSignal(giveUp.signal, send), /is in block 7, which is not final yet/);
      assert.equal(wallet.signed.length, 1);
    }
  }
});

test('a transfer told as sent to a client that cancels while the next call checks it is not taken as told by that call', async () => {
  const first = new AbortController();
  let checking = false;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: wallet.signed.length ? txIdOf('0a02cdcd') : TX_ID, raw_data: { contract: [], expiration: Date.now() + 60_000 } }),
    broadcasttransaction: (body) => ({ result: true, txid: body.txID }),
    // final at once; the first one's client gives up while the next call looks it up
    gettransactioninfobyid: (body) => { if (checking) first.abort(); return { id: body.value, blockNumber: 7 }; },
    gettransactionbyid: (body) => ({ txID: body.value }),
  });
  const cap = capabilityWith(wallet);
  await runWithRequestSignal(first.signal, () => cap.send({ to: B, amount: '1' }));
  checking = true;
  // its client never read "sent": the next call is told it went through, and sends nothing
  await assert.rejects(cap.send({ to: B, amount: '1' }), /is now on-chain in block 7\. .*already happened/);
  assert.equal(wallet.signed.length, 1);
});

test('a contract call in a final block whose final receipt cannot be read yet is not judged by any other record: its retry waits for that receipt', async () => {
  const transferTo = { type: 'TriggerSmartContract', parameter: { value: { owner_address: addressToHex(A), contract_address: addressToHex(TOKEN), data: 'a9059cbb' + addressToHex(B).slice(2).padStart(64, '0') + '1'.padStart(64, '0') } } };
  // told failed; the transaction in a final block says it succeeded, and a
  // receipt of the latest blocks that it moved nothing: neither tells it
  for (const [told, finalReceipt, expected] of [
    ['REVERT', { receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] }, /What its reply told has changed: .*\(the recipient received 1\)\. .*already happened — do not send it again/],
    ['REVERT', { receipt: { result: 'REVERT' } }, null],
    // (no answer at first: told nothing)
    [null, { receipt: { result: 'SUCCESS' }, log: [] }, /is now on-chain in block 7, but its receipt records no transfer to .*: the token did not move it/],
  ]) {
    let stage = 'sent';
    let built = 0;
    const giveUp = new AbortController();
    const wallet = fakeWallet();
    // (the one sent after is another, which goes through)
    const later = txIdOf('0a02cdcd');
    stubFetch({
      '/wallet/triggersmartcontract': () => ({ result: { result: true }, transaction: { txID: built++ ? later : TX_ID, raw_data: { contract: [], expiration: Date.now() + 60_000 } } }),
      '/wallet/broadcasttransaction': (body) => { if (told === null && stage === 'sent') throw new Error('socket hang up'); return { result: true, txid: body.txID }; },
      '/wallet/gettransactioninfobyid': (body) => {
        if (body.value === later) return { id: later, blockNumber: 9, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B)] };
        return told === null && stage === 'sent' ? {} : { id: TX_ID, blockNumber: 7, receipt: { result: stage === 'sent' ? told : 'SUCCESS' }, log: [] };
      },
      '/wallet/gettransactionbyid': () => (told === null && stage === 'sent' ? {} : { txID: TX_ID, raw_data: { contract: [transferTo] }, ret: [{ contractRet: told ?? 'SUCCESS' }] }),
      '/walletsolidity/gettransactioninfobyid': () => (stage === 'final' ? { id: TX_ID, blockNumber: 7, ...finalReceipt } : {}),
      '/walletsolidity/gettransactionbyid': () => {
        if (stage === 'final-body') giveUp.abort();
        return stage === 'sent' ? {} : { txID: TX_ID, raw_data: { contract: [transferTo] }, ret: [{ contractRet: 'SUCCESS' }] };
      },
    });
    const cap = capabilityWith(wallet);
    const send = () => cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
    await assert.rejects(send(), /The outcome is unknown|contract call failed/);
    stage = 'final-body';
    // waits for the final receipt (given up here), and sends nothing
    await assert.rejects(runWithRequestSignal(giveUp.signal, send), /is in final block, but its final receipt cannot be read yet: what it did is not known/);
    assert.match((await cap.getTransaction(TX_ID)).note, /in a final block, but its final receipt cannot be read yet: what it moved is not known/);
    stage = 'final';
    if (expected) {
      await assert.rejects(send(), expected);
      assert.equal(wallet.signed.length, 1);
    }
    await send();
    assert.equal(wallet.signed.length, 2);
  }
});

test('chain_get_tx tells what a transfer moved by its final receipt alone, and its outcome by the final record, whatever else fails', async () => {
  const body = (ret) => ({ txID: TX_ID, raw_data: { contract: [{ type: 'TriggerSmartContract', parameter: { value: { owner_address: addressToHex(A), contract_address: addressToHex(TOKEN), data: 'a9059cbb' + addressToHex(B).slice(2).padStart(64, '0') + (100).toString(16).padStart(64, '0') } } }] }, ret: [{ contractRet: ret }] });
  const receipt = (log, result = 'SUCCESS') => ({ id: TX_ID, blockNumber: 72849596, receipt: { result }, log });
  const down = new Error('503: read service unavailable');
  for (const [records, expected] of [
    // the final record has no receipt yet; that of the latest blocks, one that moved nothing: what it moved is not known
    [{ finalTx: body('SUCCESS'), liveTx: body('SUCCESS'), liveInfo: receipt([]) }, { final: true, result: 'SUCCESS', received: undefined, note: /final receipt cannot be read yet: what it moved is not known/ }],
    // …nor the transaction: told by the final receipt, with the body of the latest blocks
    [{ finalInfo: receipt([transferLog(TOKEN, A, B, 100n)]), liveTx: body('REVERT'), liveInfo: receipt([], 'REVERT') }, { final: true, result: 'SUCCESS', received: '100', block: 72849596 }],
    // its final body cannot be read: the final receipt still tells it, not a failure the latest blocks tell
    [{ finalTx: down, finalInfo: receipt([transferLog(TOKEN, A, B, 100n)]), liveTx: body('REVERT'), liveInfo: receipt([], 'REVERT') }, { final: true, result: 'SUCCESS', received: '100', block: 72849596 }],
    // the record of the latest blocks fails
    [{ finalTx: body('SUCCESS'), finalInfo: receipt([transferLog(TOKEN, A, B, 100n)]), liveTx: down, liveInfo: down }, { final: true, result: 'SUCCESS', received: '100', block: 72849596 }],
    // …or a final lookup answers with an error of its own (HTTP 200): the other one still tells it
    [{ finalTx: { Error: 'busy' }, finalInfo: receipt([transferLog(TOKEN, A, B, 100n)]), liveTx: body('SUCCESS'), liveInfo: receipt([]) }, { final: true, result: 'SUCCESS', received: '100', block: 72849596 }],
    // the final record fails: what the latest blocks tell, said to be no more than that
    [{ finalTx: down, finalInfo: down, liveTx: body('SUCCESS'), liveInfo: receipt([transferLog(TOKEN, A, B, 100n)]) }, { final: false, result: 'SUCCESS', received: '100', note: /record of final blocks could not be read/ }],
  ]) {
    const answer = (record) => () => { if (record instanceof Error) throw record; return record ?? {}; };
    stubFetch({
      '/wallet/gettransactionbyid': answer(records.liveTx),
      '/wallet/gettransactioninfobyid': answer(records.liveInfo),
      '/walletsolidity/gettransactionbyid': answer(records.finalTx),
      '/walletsolidity/gettransactioninfobyid': answer(records.finalInfo),
    });
    const tx = await capabilityWith().getTransaction(TX_ID);
    assert.equal(tx.final, expected.final);
    assert.equal(tx.result, expected.result);
    assert.equal(tx.token_transfer.received, expected.received);
    if (expected.block) assert.equal(tx.block_number, expected.block);
    if (expected.note) assert.match(tx.note, expected.note);
    else assert.equal(tx.note, undefined);
  }
});

test('a transfer of TRX in a final block whose record has no receipt for it is judged by the final block alone, and not waited for', async () => {
  let broadcastFails = true;
  const wallet = fakeWallet();
  stubFetch({
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [], expiration: 1000 } }),
    broadcasttransaction: () => {
      if (broadcastFails) throw new Error('socket hang up');
      return { result: true, txid: TX_ID };
    },
    '/wallet/gettransactionbyid': () => ({}),
    // (the record of the latest blocks fails meanwhile: it is not needed)
    '/wallet/gettransactioninfobyid': () => { if (!broadcastFails) throw new Error('503: service unavailable'); return {}; },
    // (…and so does the final receipt lookup: the final body tells it)
    '/walletsolidity/gettransactioninfobyid': () => { if (!broadcastFails) throw new Error('503: service unavailable'); return {}; },
    '/walletsolidity/gettransactionbyid': () => (broadcastFails ? {} : { txID: TX_ID, ret: [{ contractRet: 'SUCCESS' }] }),
  });
  const cap = capabilityWith(wallet);
  await assert.rejects(cap.send({ to: B, amount: '1' }), /The outcome is unknown/);
  broadcastFails = false;
  await assert.rejects(cap.send({ to: B, amount: '1' }), /is on-chain in a final block\. .*already happened/);
  await cap.send({ to: B, amount: '1' });
  assert.equal(wallet.signed.length, 2);
});

test('a transfer the node took in counts as in a block once the record of final blocks holds it, though that of the latest blocks fails', async () => {
  let first = true;
  const wallet = fakeWallet();
  stubFetch({
    // (one that has not expired: it is not forgotten as such)
    '/wallet/createtransaction': () => ({ txID: first ? TX_ID : txIdOf('0a02cdcd'), raw_data: { contract: [], expiration: Date.now() + 60_000 } }),
    ...accepted,
    '/wallet/gettransactionbyid': () => { throw new Error('503: read service unavailable'); },
    '/wallet/gettransactioninfobyid': () => { throw new Error('503: read service unavailable'); },
    '/walletsolidity/gettransactionbyid': (body) => ({ txID: body.value }),
  });
  const cap = capabilityWith(wallet);
  await cap.send({ to: B, amount: '1' });
  first = false;
  const started = Date.now();
  await cap.send({ to: B, amount: '2' });
  assert.ok(Date.now() - started < 2000);
  assert.equal(wallet.signed.length, 2);
});

