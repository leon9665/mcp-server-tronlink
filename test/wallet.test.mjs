import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TronLinkWallet, runWithRequestSignal, createSigner } from '../dist/wallet.js';
import { addressToHex } from '../dist/capabilities/tron-crypto.js';

const A = 'TE1T2K12pGx6fHhQLvuZC5vNYGcEDPfaGg';
const B = 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr';
const TX_ID = 'ab'.repeat(32);

const txFor = (owner) => ({
  txID: TX_ID,
  raw_data: { contract: [{ parameter: { value: { owner_address: owner } } }] },
  raw_data_hex: '0a02',
});

/**
 * A wallet wired to a fake signer instead of the real tronlink-signer, so no
 * browser is opened. `connect` / `sign` decide how each request is answered.
 */
function walletWith({ connect, sign, connectTimeoutMs } = {}) {
  const calls = { connect: 0, sign: [] };
  let connected = null;
  const signer = {
    getConnectedWallet: () => connected,
    connectWallet: async (network, options) => {
      calls.connect++;
      const result = await (connect ?? (() => ({ address: A, network })))(network, options, calls.connect);
      connected = result;
      return result;
    },
    /** Behave like tronlink-signer after TronLink reports an account change */
    forget: () => { connected = null; },
    signTransaction: async (transaction, network, broadcast, options) => {
      calls.sign.push({ transaction, network, broadcast, options });
      return (sign ?? ((tx) => ({ signedTransaction: { ...tx, signature: ['sig'] } })))(transaction);
    },
    stop: async () => {},
  };
  const wallet = new TronLinkWallet('tron:nile', undefined, connectTimeoutMs);
  wallet.signer = signer;
  wallet.ensureStarted = async () => signer;
  return { wallet, calls, signer };
}

/** Rejects like the signer does when its request is aborted. */
const untilAborted = (_network, options) =>
  new Promise((_, reject) => {
    const fail = () => reject(new Error('CANCELLED_BY_CALLER'));
    if (options.signal.aborted) fail();
    else options.signal.addEventListener('abort', fail, { once: true });
  });

test('getAddress connects on first use and then reuses the connection', async () => {
  const { wallet, calls } = walletWith();
  assert.equal(await wallet.getAddress(), A);
  assert.equal(await wallet.getAddress(), A);
  assert.equal(calls.connect, 1);
});

test('connect maps the server network id to the signer network', async () => {
  let seen;
  const { wallet } = walletWith({ connect: (network) => { seen = network; return { address: A, network }; } });
  assert.deepEqual(await wallet.connect(), { address: A, network: 'nile' });
  assert.equal(seen, 'nile');
});

test('connect retries when TronLink reports a wallet change', async () => {
  const { wallet, calls } = walletWith({
    connect: (network, _options, attempt) => {
      if (attempt === 1) throw new Error('WALLET_CHANGED: account');
      return { address: A, network };
    },
  });
  assert.equal((await wallet.connect()).address, A);
  assert.equal(calls.connect, 2);
});

test('connect fails with a clear message when TronLink never answers', async () => {
  // AbortSignal.timeout() does not keep the process alive on its own; the real
  // server is kept alive by stdio and the approval HTTP server.
  const keepAlive = setInterval(() => {}, 50);
  try {
    const { wallet } = walletWith({ connect: untilAborted, connectTimeoutMs: 100 });
    await assert.rejects(wallet.connect(), /TronLink did not respond within 0\.1 seconds.*installed and unlocked.*no other request is waiting/);
  } finally {
    clearInterval(keepAlive);
  }
});

test('connect explains a failure to reach the browser', async () => {
  const { wallet } = walletWith({ connect: () => { throw new Error('spawn xdg-open ENOENT'); } });
  await assert.rejects(
    wallet.connect(),
    /Could not connect to TronLink \(spawn xdg-open ENOENT\)\. Make sure a default browser with the TronLink extension can be opened/,
  );
});

test('connect gives up after repeated wallet changes and reports the last one', async () => {
  const { wallet, calls } = walletWith({ connect: () => { throw new Error('WALLET_CHANGED: account'); } });
  await assert.rejects(wallet.connect(), /^Error: WALLET_CHANGED: account$/);
  assert.equal(calls.connect, 4);
});

test('stop also shuts down a signer that is still starting', async () => {
  const wallet = new TronLinkWallet('tron:nile');
  let stopped = false;
  wallet.startPromise = new Promise((resolve) => setTimeout(() => resolve({ stop: async () => { stopped = true; } }), 20));
  await wallet.stop();
  assert.equal(stopped, true);
});

test('a signature that is not confirmed in time is withdrawn with a clear message', async () => {
  const keepAlive = setInterval(() => {}, 50);
  try {
    const { wallet, calls } = walletWith({ sign: () => new Promise(() => {}) });
    wallet.confirmTimeoutMs = 100;
    const signer = await wallet.ensureStarted();
    // Behave like tronlink-signer: the request is withdrawn when its signal aborts
    signer.signTransaction = (transaction, network, broadcast, options) => {
      calls.sign.push({ options });
      return untilAborted(network, options);
    };
    await assert.rejects(
      wallet.signTransaction(txFor(A)),
      /not confirmed in TronLink within 0\.1 seconds and was withdrawn from the approval page; nothing was signed or broadcast/,
    );
    assert.equal(calls.sign[0].options.signal.aborted, true);
  } finally {
    clearInterval(keepAlive);
  }
});

test('the signer ignores an unrelated TRON_NETWORK and leaves the variable as it was', () => {
  const previous = process.env.TRON_NETWORK;
  process.env.TRON_NETWORK = 'not-a-network';
  try {
    const signer = createSigner('nile');
    assert.equal(signer.getConfig().network, 'nile');
    assert.equal(process.env.TRON_NETWORK, 'not-a-network');
  } finally {
    if (previous === undefined) delete process.env.TRON_NETWORK;
    else process.env.TRON_NETWORK = previous;
  }
});

test('a wallet change reported by TronLink makes the next call read the account again', async () => {
  // The wallet keeps no account of its own: it relies on tronlink-signer
  // forgetting the connected account (it does the same when the page closes).
  const wallet = new TronLinkWallet('tron:nile');
  const signer = await wallet.ensureStarted(); // local approval server only — no browser is opened
  try {
    signer.connectedWallet = { address: A, network: 'nile' };
    assert.equal(await wallet.getAddress(), A);
    signer.httpServer.onWalletChanged('account');
    assert.equal(signer.getConnectedWallet(), null);
  } finally {
    await wallet.stop();
  }
});

test('a cancelled request stays a cancellation, not a timeout', async () => {
  const { wallet } = walletWith({ connect: untilAborted });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    runWithRequestSignal(controller.signal, () => wallet.getAddress()),
    /CANCELLED_BY_CALLER/,
  );
});

test('signTransaction passes the request signal so a cancelled call withdraws the approval', async () => {
  const { wallet, calls } = walletWith();
  const controller = new AbortController();
  await runWithRequestSignal(controller.signal, () => wallet.signTransaction(txFor(A)));
  const { signal } = calls.sign[0].options;
  assert.equal(signal.aborted, false);
  controller.abort();
  assert.equal(signal.aborted, true);
});

test('signTransaction returns our transaction body with the wallet signature, without broadcasting', async () => {
  const { wallet, calls } = walletWith({
    sign: (tx) => ({ signedTransaction: { ...tx, visible: false, signature: ['abc'] } }),
  });
  const unsigned = txFor(A);
  const signed = await wallet.signTransaction(unsigned);

  assert.deepEqual(signed, { ...unsigned, signature: ['abc'] });
  assert.equal(calls.sign.length, 1);
  assert.equal(calls.sign[0].broadcast, false);
  assert.equal(calls.sign[0].network, 'nile');
});

test('signTransaction accepts a hex owner address for the connected account', async () => {
  const { wallet } = walletWith();
  const signed = await wallet.signTransaction(txFor(addressToHex(A)));
  assert.deepEqual(signed.signature, ['sig']);
});

test('signTransaction refuses a transaction built for another account and never asks the wallet', async () => {
  const { wallet, calls } = walletWith();
  await assert.rejects(
    wallet.signTransaction(txFor(B)),
    new RegExp(`built for ${B} but the selected account is ${A}`),
  );
  assert.equal(calls.sign.length, 0);
});

test('signTransaction asks TronLink again once the known account was dropped', async () => {
  const accounts = [A, B];
  const { wallet, calls, signer } = walletWith({
    connect: (network, _options, attempt) => ({ address: accounts[attempt - 1], network }),
  });
  assert.equal(await wallet.getAddress(), A);
  await wallet.signTransaction(txFor(A)); // the known account is used, no new connect
  assert.equal(calls.connect, 1);

  // TronLink reports a switch to B: the signer drops the account it knew
  signer.forget();
  await assert.rejects(wallet.signTransaction(txFor(A)), /built for .* but the selected account is TEHc/);
  assert.equal(calls.connect, 2);
  assert.equal(calls.sign.length, 1);
});

test('concurrent callers share one connect request', async () => {
  let release;
  const { wallet, calls } = walletWith({
    connect: (network) => new Promise((resolve) => { release = () => resolve({ address: A, network }); }),
  });
  const pending = [wallet.connect(), wallet.connect(), wallet.connect()];
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  assert.deepEqual((await Promise.all(pending)).map((c) => c.address), [A, A, A]);
  assert.equal(calls.connect, 1);
});

test('one caller cancelling does not fail another caller waiting on the same connect', async () => {
  let release;
  const { wallet } = walletWith({
    connect: (network) => new Promise((resolve) => { release = () => resolve({ address: A, network }); }),
  });
  const controller = new AbortController();
  const cancelled = runWithRequestSignal(controller.signal, () => wallet.connect());
  const other = runWithRequestSignal(new AbortController().signal, () => wallet.connect());
  controller.abort();
  await assert.rejects(cancelled, /CANCELLED_BY_CALLER/);
  release();
  assert.equal((await other).address, A);
});

test('signTransaction rejects a result without a signature', async () => {
  const { wallet } = walletWith({ sign: (tx) => ({ signedTransaction: { ...tx } }) });
  await assert.rejects(wallet.signTransaction(txFor(A)), /returned no signature/);
});

test('signTransaction rejects a result for a different transaction', async () => {
  const { wallet } = walletWith({
    sign: (tx) => ({ signedTransaction: { ...tx, txID: 'cd'.repeat(32), signature: ['sig'] } }),
  });
  await assert.rejects(wallet.signTransaction(txFor(A)), /different transaction/);
});

test('signTransaction explains a refusal from TronLink', async () => {
  const { wallet } = walletWith({ sign: () => { throw new Error('Confirmation declined by user'); } });
  await assert.rejects(
    wallet.signTransaction(txFor(A)),
    /not signed: it was rejected in TronLink, or TronLink could not sign it \(Confirmation declined by user\)/,
  );
});

test('signTransaction asks for a retry when the wallet changes during confirmation', async () => {
  const { wallet } = walletWith({ sign: () => { throw new Error('WALLET_CHANGED: account'); } });
  await assert.rejects(wallet.signTransaction(txFor(A)), /changed while waiting for confirmation\. Retry/);
});
