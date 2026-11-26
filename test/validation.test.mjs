import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { TronLinkOnChainCapability } from '../dist/capabilities/on-chain.js';
import { TronLinkGasFreeCapability } from '../dist/capabilities/gasfree.js';
import { addressToHex } from '../dist/capabilities/tron-crypto.js';

const A = 'TE1T2K12pGx6fHhQLvuZC5vNYGcEDPfaGg';
const B = 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr';
const TOKEN = 'TF17BgPaZYbz8oxbjhriubPDsA7ArKoLX3';
const TRX_PLACEHOLDER = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Record every request; the node "answers" with an error so nothing gets signed. */
function recordRequests({ quote = '1000000' } = {}) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const answer = (value) => ({ ok: true, status: 200, json: async () => value, text: async () => JSON.stringify(value) });
    if (target.includes('routerUniversal')) {
      return answer({
        code: 0,
        message: 'ok',
        data: [{
          amountIn: '1', amountInRaw: new URL(target).searchParams.get('amountIn'), amountOut: '1', amountOutRaw: quote,
          tokens: [TRX_PLACEHOLDER, TOKEN], symbols: ['TRX', 'JST'], poolVersions: ['v2'], impact: '0',
        }],
      });
    }
    requests.push({ url: target, body });
    // The swap balance check passes, so the request after it is what each test looks at
    if (target.includes('/wallet/getaccount')) return answer({ balance: Number.MAX_SAFE_INTEGER });
    if (body?.function_selector === 'balanceOf(address)') {
      return answer({ result: { result: true }, constant_result: ['f'.repeat(32).padStart(64, '0')] });
    }
    return answer({ Error: 'stop', result: { code: 'STOP', message: '' } });
  };
  return requests;
}

function capability() {
  const wallet = {
    addressCalls: 0,
    getAddress: async () => {
      wallet.addressCalls++;
      return A;
    },
    signTransaction: async () => {
      throw new Error('must not sign');
    },
  };
  return { wallet, cap: new TronLinkOnChainCapability({ wallet, tronGridUrl: 'https://nile.trongrid.io', network: 'tron:nile' }) };
}

/** The call must fail with `pattern`, without touching the wallet or the node. */
async function rejectedLocally(call, pattern) {
  const requests = recordRequests();
  const { wallet, cap } = capability();
  await assert.rejects(call(cap), pattern);
  assert.deepEqual(requests.map((r) => r.url), [], 'no request should reach the node');
  assert.equal(wallet.addressCalls, 0, 'the wallet should not be touched');
}

// ── Amounts ─────────────────────────────────────────────

for (const amount of ['0', '-1', 'abc', '', '1e-7', '1.1234567', '0.0000001', '9007199254.740992']) {
  test(`TRX amount ${JSON.stringify(amount)} is rejected`, async () => {
    await rejectedLocally((cap) => cap.send({ to: B, amount }), /Invalid amount/);
  });
}

for (const [amount, sun] of [[' 1.5 ', 1_500_000], ['0.000001', 1], ['9007199254.740991', Number.MAX_SAFE_INTEGER], [2, 2_000_000]]) {
  test(`TRX amount ${JSON.stringify(amount)} is converted exactly to ${sun} sun`, async () => {
    const requests = recordRequests();
    await capability().cap.send({ to: B, amount }).catch(() => {});
    assert.equal(requests.find((r) => r.url.endsWith('/wallet/createtransaction')).body.amount, sun);
  });
}

for (const amount of ['0', '-1', '', '1.5', ' ', '0x10']) {
  test(`TRC20 amount ${JSON.stringify(amount)} is rejected`, async () => {
    await rejectedLocally(
      (cap) => cap.send({ to: B, amount, token_type: 'TRC20', contract_address: TOKEN }),
      /Invalid amount: .* positive whole number in the token's smallest unit/,
    );
  });
}

test('a TRC20 amount above uint256 is rejected', async () => {
  await rejectedLocally(
    (cap) => cap.send({ to: B, amount: (1n << 256n).toString(), token_type: 'TRC20', contract_address: TOKEN }),
    /too large/,
  );
});

test('a TRC10 amount that does not fit a JSON number is rejected, and token_id must be numeric', async () => {
  await rejectedLocally(
    (cap) => cap.send({ to: B, amount: '9007199254740992', token_type: 'TRC10', token_id: '1007445' }),
    /too large/,
  );
  await rejectedLocally((cap) => cap.send({ to: B, amount: '1', token_type: 'TRC10', token_id: 'BTT' }), /numeric token ID/);
});

for (const amount_trx of [0, -1, 1e-7, 1.0000005, Number.NaN]) {
  test(`stake amount_trx ${amount_trx} is rejected`, async () => {
    await rejectedLocally((cap) => cap.stake({ action: 'freeze', amount_trx, resource: 'ENERGY' }), /Invalid amount_trx/);
  });
}

test('delegation needs a valid receiver and amount before the wallet is used', async () => {
  await rejectedLocally((cap) => cap.resource({ action: 'delegate', receiver: 'nope', amount_trx: 1 }), /Invalid receiver/);
  await rejectedLocally((cap) => cap.resource({ action: 'delegate', receiver: B, amount_trx: 0 }), /Invalid amount_trx/);
  await rejectedLocally((cap) => cap.resource({ action: 'undelegate', receiver: B }), /amount_trx is required/);
});

// ── Addresses ───────────────────────────────────────────

for (const to of [
  '0x2f5b9576cd722edb721e516f663272b2a30d8cf2', // EVM style
  'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPX', // bad checksum
  'not-an-address',
  '',
  '41' + 'a'.repeat(39),
  addressToHex(B), // hex: the node rejects it with visible: true
]) {
  test(`recipient ${JSON.stringify(to)} is rejected`, async () => {
    await rejectedLocally((cap) => cap.send({ to, amount: '1' }), /Invalid to: .* is not a TRON address/);
  });
}

test('a hex recipient is refused with a hint to use base58', async () => {
  await rejectedLocally((cap) => cap.send({ to: addressToHex(B), amount: '1' }), /expected base58 "T…"/);
});

test('read-only queries reject an invalid address instead of putting it in a URL', async () => {
  for (const call of [
    (cap) => cap.getAccount('../wallet/x'),
    (cap) => cap.getTokens('TBad'),
    (cap) => cap.getStakingInfo('0xabc'),
    (cap) => cap.getHistory({ address: `${B}/transactions?x=` }),
  ]) {
    await rejectedLocally(call, /Invalid address/);
  }
});

test('history limit is bounded and the fingerprint is URL-encoded', async () => {
  for (const limit of [0, -1, 201, 1.5]) {
    await rejectedLocally((cap) => cap.getHistory({ address: B, limit }), /Invalid limit/);
  }
  const requests = recordRequests();
  await capability().cap.getHistory({ address: B, fingerprint: 'x&only_to=true&limit=999' }).catch(() => {});
  assert.match(requests[0].url, /\?limit=20&fingerprint=x%26only_to%3Dtrue%26limit%3D999$/);
});

// ── Swaps ───────────────────────────────────────────────

const swap = (extra) => ({ action: 'execute', from_token: 'TRX', to_token: TOKEN, amount: '1000000', ...extra });

for (const amount of ['0', '-5', '', '1.5']) {
  test(`swap amount ${JSON.stringify(amount)} is rejected`, async () => {
    await rejectedLocally((cap) => cap.swap(swap({ amount })), /Invalid amount/);
    await rejectedLocally((cap) => cap.swapV3(swap({ amount })), /Invalid amount/);
  });
}

test('swap tokens must be valid and different', async () => {
  await rejectedLocally((cap) => cap.swap(swap({ to_token: 'not-a-token' })), /Invalid to_token/);
  await rejectedLocally((cap) => cap.swap(swap({ from_token: TOKEN, to_token: TOKEN })), /must be different/);
  await rejectedLocally((cap) => cap.swap(swap({ from_token: 'trx', to_token: 'TRX' })), /must be different/);
});

test('a V3 swap to TRX is refused: the V3 router would pay out WTRX', async () => {
  await rejectedLocally((cap) => cap.swapV3(swap({ from_token: TOKEN, to_token: 'TRX' })), /cannot pay out TRX/);
});

test('a TRX swap amount that does not fit a JSON number is rejected', async () => {
  await rejectedLocally((cap) => cap.swap(swap({ amount: '9007199254740992' })), /too large/);
});

test('a swap whose route quotes no output is not sent', async () => {
  for (const quote of ['0', '', 'NaN']) {
    const requests = recordRequests({ quote });
    await assert.rejects(capability().cap.swap(swap()), /quotes no usable output/);
    assert.ok(!requests.some((r) => r.url.endsWith('/wallet/triggersmartcontract')));
  }
});

for (const fee_tier of [-1, 0, 123, 3000.5, 1 << 24]) {
  test(`swapV3 fee_tier ${fee_tier} is rejected`, async () => {
    await rejectedLocally((cap) => cap.swapV3(swap({ fee_tier })), /Invalid fee_tier/);
  });
}

for (const sqrt_price_limit of ['-1', '1.5', 'abc', (1n << 160n).toString()]) {
  test(`swapV3 sqrt_price_limit ${JSON.stringify(sqrt_price_limit)} is rejected`, async () => {
    await rejectedLocally((cap) => cap.swapV3(swap({ sqrt_price_limit })), /Invalid sqrt_price_limit/);
  });
}

// ── Multisig ────────────────────────────────────────────

for (const [label, params, pattern] of [
  ['no co-signers', { cosigner_addresses: [], threshold: 1 }, /1 to 4 co-signer/],
  ['more than 4 co-signers', { cosigner_addresses: [B, TOKEN, TRX_PLACEHOLDER, A, B], threshold: 2 }, /1 to 4 co-signer/],
  ['an invalid co-signer', { cosigner_addresses: ['nope'], threshold: 2 }, /Invalid cosigner_addresses\[0\]/],
  ['threshold 0', { cosigner_addresses: [B], threshold: 0 }, /Invalid threshold/],
  ['a fractional threshold', { cosigner_addresses: [B], threshold: 1.5 }, /Invalid threshold/],
  ['a threshold above the number of keys', { cosigner_addresses: [B], threshold: 3 }, /between 1 and 2/],
]) {
  test(`multisig setup rejects ${label}`, async () => {
    await rejectedLocally((cap) => cap.setupMultisig(params), pattern);
  });
}

test('multisig setup rejects duplicate co-signers and this account as a co-signer', async () => {
  recordRequests();
  const { cap } = capability();
  await assert.rejects(cap.setupMultisig({ cosigner_addresses: [B, B], threshold: 2 }), /must be distinct/);
  await assert.rejects(cap.setupMultisig({ cosigner_addresses: [A], threshold: 2 }), /must not include this account/);
});

test('creating a multisig transaction checks recipient, amount and permission', async () => {
  await rejectedLocally((cap) => cap.createMultisigTx({ to: 'nope', amount_sun: 1 }), /Invalid to/);
  for (const amount_sun of [0, -1, 1.5]) {
    await rejectedLocally((cap) => cap.createMultisigTx({ to: B, amount_sun }), /Invalid amount_sun/);
  }
  await rejectedLocally((cap) => cap.createMultisigTx({ to: B, amount_sun: 1, permission_id: 0 }), /Invalid permission_id/);
});

// ── GasFree ─────────────────────────────────────────────

test('GasFree calls reject invalid addresses and paging values before any request', async () => {
  const requests = recordRequests();
  const gasFree = new TronLinkGasFreeCapability({
    baseUrl: 'https://open-test.gasfree.io/nile/',
    wallet: { getAddress: async () => A },
  });
  await assert.rejects(gasFree.getAccount('../x'), /Invalid address/);
  await assert.rejects(gasFree.getTransactions({ address: B, limit: 0 }), /Invalid limit/);
  await assert.rejects(gasFree.getTransactions({ address: B, offset: -1 }), /Invalid offset/);
  assert.deepEqual(requests, []);
});

test('GasFree transfers are refused: they need a TIP-712 permit the server does not sign yet', async () => {
  const gasFree = new TronLinkGasFreeCapability({
    baseUrl: 'https://open-test.gasfree.io/nile/',
    wallet: { getAddress: async () => A },
  });
  await assert.rejects(
    gasFree.send({ to: B, amount: '1', contract_address: TOKEN }),
    /^Error: GasFree transfers are not supported yet\.$/,
  );
});

test('a GasFree base URL without a trailing slash still reaches the API paths', async () => {
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ data: [] }), text: async () => '' };
  };
  const gasFree = new TronLinkGasFreeCapability({ baseUrl: ' https://open-test.gasfree.io/nile ', wallet: { getAddress: async () => A } });
  await gasFree.getAccount(B).catch(() => {});
  assert.ok(urls.length > 0);
  for (const url of urls) assert.match(url, /^https:\/\/open-test\.gasfree\.io\/nile\/api\/v1\//);
});
