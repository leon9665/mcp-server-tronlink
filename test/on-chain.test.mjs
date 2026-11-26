import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { OutcomeUnknownError, TronLinkOnChainCapability, withoutFailurePrefix } from '../dist/capabilities/on-chain.js';
import { addressToHex } from '../dist/capabilities/tron-crypto.js';
import { runWithRequestSignal } from '../dist/wallet.js';

const A = 'TE1T2K12pGx6fHhQLvuZC5vNYGcEDPfaGg';
const B = 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr';
const TOKEN = 'TF17BgPaZYbz8oxbjhriubPDsA7ArKoLX3';
const TRX_PLACEHOLDER = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';
import { createHash } from 'node:crypto';

/** Raw transactions by txID: a txID is the hash of the raw transaction, and that is checked before signing. */
const RAW_BY_TX_ID = new Map();
function txIdOf(rawHex) {
  const txId = createHash('sha256').update(Buffer.from(rawHex, 'hex')).digest('hex');
  RAW_BY_TX_ID.set(txId, rawHex);
  return txId;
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
  // Swaps check the TRX balance first; unless a test says otherwise, it is ample (listed last, after getaccountresource)
  if (!('/wallet/getaccount' in routes)) routes['/wallet/getaccount'] = () => ({ balance: 1e15 });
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
    for (const [fragment, handler] of Object.entries(routes)) {
      if (!target.includes(fragment)) continue;
      const answer = await handler(body, target);
      withRawData(answer);
      withRawData(answer?.transaction);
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
    '/wallet/getaccount': () => ({ address: B, balance: 5 }),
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
          raw_data: { contract: [{ type: 'TriggerSmartContract', parameter: { value: { owner_address: body.owner_address } } }] },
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
      raw_data: { expiration: 1900000000000, contract: [{ parameter: { value: { owner_address: A } } }] },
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
        raw_data: { contract: [{ type: 'TriggerSmartContract', parameter: { value: { owner_address: A } } }] },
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

test('a token transfer whose call succeeded without moving the tokens is not reported as sent', async () => {
  // USDT answers a successful transfer with "false", so the answer tells nothing: the Transfer event does
  const succeeded = { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, contractResult: ['0'.repeat(64)] };
  for (const log of [
    undefined, // the token refused without failing the call
    [transferLog(TOKEN, A, B, 0n)], // moved nothing
    [transferLog(TOKEN, A, TOKEN)], // moved them elsewhere
    [transferLog(TRX_PLACEHOLDER, A, B)], // another contract's event
  ]) {
    const { error } = await sendTrc20With({ ...succeeded, log });
    assert.equal(
      error,
      `Transaction ${TX_ID} was confirmed, but the token recorded no transfer to ${B}: it may have refused it ` +
        'without failing the call. Check the balances before sending again.',
    );
  }
  const { result } = await sendTrc20With({ ...succeeded, log: [transferLog(TRX_PLACEHOLDER, A, B), transferLog(TOKEN, A, B)] });
  assert.equal(result.success, true);
});

test('a token that keeps a fee: the result says what the recipient received', async () => {
  const fee = transferLog(TOKEN, A, TOKEN, 5n);
  const { result } = await sendTrc20With({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B, 95n), fee] }, 1, '100');
  assert.equal(result.message, `Sent 100 TRC20(${TOKEN}) to ${B}; the recipient received 95`);
  const whole = await sendTrc20With({ id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log: [transferLog(TOKEN, A, B, 100n)] }, 1, '100');
  assert.equal(whole.result.message, `Sent 100 TRC20(${TOKEN}) to ${B}`);
});

test('a token transfer whose result comes late is judged by its Transfer event too', async () => {
  for (const [log, expected] of [
    [[], new RegExp(`^Error: Transaction ${TX_ID}, sent earlier without a known outcome, is now on-chain in block 7, but the token recorded no transfer to ${B}`)],
    [[transferLog(TOKEN, A, B)], /already happened — do not send it again/],
    // a token that kept a fee: what arrived is said, as when the result comes at once
    [[transferLog(TOKEN, A, B, 95n)], /on-chain in block 7 \(the recipient received 95\)\. This transaction was not started/],
  ]) {
    let landed = false;
    stubFetch({
      '/wallet/triggersmartcontract': () => ({
        result: { result: true },
        transaction: { txID: TX_ID, raw_data: { contract: [{ type: 'TriggerSmartContract' }], expiration: 1000 } },
      }),
      '/wallet/broadcasttransaction': () => { throw new Error('socket hang up'); },
      '/wallet/gettransactionbyid': () => ({}),
      '/wallet/gettransactioninfobyid': () => (landed ? { id: TX_ID, blockNumber: 7, receipt: { result: 'SUCCESS' }, log } : {}),
      '/wallet/getblock': () => ({ block_header: { raw_data: { timestamp: 500 } } }),
    });
    const cap = capabilityWith();
    const send = () => cap.send({ to: B, amount: '1', token_type: 'TRC20', contract_address: TOKEN });
    await assert.rejects(send(), /The outcome is unknown/);
    landed = true;
    await assert.rejects(send(), expected);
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
      'the call was reverted and only the fee (1.5 TRX) was charged.',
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

test('the node network is checked once, and again after a failed lookup', async () => {
  let lookups = 0;
  stubFetch({
    getblockbynum: () => {
      if (++lookups === 1) throw new Error('node unreachable');
      return { blockID: NILE_GENESIS };
    },
    '/wallet/createtransaction': () => ({ txID: TX_ID, raw_data: { contract: [] } }),
    '/wallet/broadcasttransaction': () => ({ result: true, txid: TX_ID }),
  });
  const capability = capabilityWith();
  await assert.rejects(capability.send({ to: B, amount: '1' }), /node unreachable/);
  await capability.send({ to: B, amount: '1' });
  await capability.send({ to: B, amount: '1' });
  assert.equal(lookups, 2);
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
    new RegExp(`rejected in TronLink Note: the token approval \\(tx ${APPROVAL_ID}\\) was already broadcast and remains in effect; the swap itself was not executed\\.`),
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
      transaction: { txID: TX_ID, raw_data: { contract: [{ type: 'TriggerSmartContract' }] } },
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
      return { transaction: { txID: APPROVAL_ID, raw_data: { contract: [{ type: 'TriggerSmartContract' }] } } };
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
  assert.match(error.message, new RegExp(`the token approval \\(tx ${approvalId}\\) was already broadcast and remains in effect\\.$`));
  assert.doesNotMatch(error.message, /not executed/);
  // still an unknown outcome, which the server does not report as "Failed to …"
  assert.ok(error instanceof OutcomeUnknownError);
});

test('an approval that fails or has an unknown outcome says it was the approval, and that the swap was not sent', async () => {
  for (const [approvalBroadcast, expected, unknown] of [
    [() => { throw new Error('socket hang up'); }, /^Token approval: The outcome is unknown .* — the swap was not sent\.$/, true],
    [() => ({ result: false, code: 'SIGERROR', message: '' }), /^Token approval: .*was not broadcast\) — the swap was not sent\.$/, false],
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
      gettransactioninfobyid: () => ({}),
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
    gettransactioninfobyid: (body) => (approvalLanded && body.value === APPROVAL_ID ? { id: APPROVAL_ID, blockNumber: 7 } : {}),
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
      return {};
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
    new RegExp(`^Error: swap failed Note: the token approval \\(tx ${approvalId}\\) was already broadcast and remains in effect; the swap itself was not executed\\.$`),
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
    '/v1/accounts/': () => ({ data: [{ trc20: [{ [TOKEN]: '1000' }, { [USDT]: '3359598' }] }] }),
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
    '/v1/accounts/': () => ({ data: [{ trc20: [{ [TOKEN]: '1000' }] }] }),
  });

  await assert.rejects(
    capabilityWith(wallet).swap({ action: 'execute', from_token: TOKEN, to_token: 'TRX', amount: '1000' }),
    /Could not read the allowance/,
  );
  assert.equal(wallet.signed.length, 0, 'the approval must not be skipped and the swap signed');

  const tokens = await capabilityWith(wallet).getTokens(B);
  assert.equal(tokens.trc20[0].decimals, null);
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
  // a minute past it without it: settled
  chainTime = 61_001;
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
    gettransactioninfobyid: () => (landed ? { id: TX_ID, blockNumber: 7 } : {}),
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

test('an unsettled transaction past its expiration is kept when the other lookup still finds it', async () => {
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
  await assert.rejects(cap.send({ to: B, amount: '1' }), new RegExp(`Transaction ${TX_ID}, sent earlier, has no outcome yet`));
  assert.equal(wallet.signed.length, 1);
  seenByNode = false;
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
  assert.match(fee.note, /received 95 of the 100 sent/);

  log = [];
  const refused = await cap.getTransaction(TX_ID);
  assert.equal(refused.token_transfer.received, '0');
  assert.match(refused.note, /recorded no transfer to .*nothing was received/);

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
    // not a TRC721 contract: supportsInterface fails
    triggerconstantcontract: () => ({ result: { result: true }, transaction: { ret: [{ ret: 'FAILED' }] } }),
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
  assert.match(tx.note, /no transfer of item 240317 .*nothing was received/);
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
  assert.equal(tx.note, undefined);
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
  assert.match(result.message, new RegExp(`^undelegate 1 TRX BANDWIDTH from ${B}$`));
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
  assert.deepEqual(result, { success: true, tx_id: TX_ID, message: `Sent 1.5 TRX to ${B}` });
});

test('a TRC20 transfer calls transfer(recipient, amount) on the token contract', async () => {
  let call;
  stubFetch({
    triggersmartcontract: (body) => { call = body; return { result: { result: true }, transaction: unsigned() }; },
    gettransactioninfobyid: () => ({ id: TX_ID, blockNumber: 1, receipt: { result: 'SUCCESS' } }),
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
    assert.deepEqual(result, { success: true, tx_id: TX_ID, message: `${action} 2 TRX for ENERGY` });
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
  assert.deepEqual(result, { success: true, tx_id: TX_ID, message: `delegate 3 TRX BANDWIDTH to ${B}` });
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
      getblock: () => ({ block_header: { raw_data: { timestamp: 0 } } }),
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
