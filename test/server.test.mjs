import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url));

/** The caller's environment without any server configuration, plus `overrides`. */
function serverEnv(overrides = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(TL_|TRON_|TRONLINK_)/.test(key)) env[key] = value;
  }
  return { ...env, ...overrides };
}

/** Start the server with stdin closed (it shuts down right away) and return what it logged. */
function startupLog(overrides) {
  const { stderr } = spawnSync(process.execPath, [SERVER], {
    env: serverEnv(overrides),
    input: '',
    encoding: 'utf8',
    timeout: 30_000,
  });
  return stderr;
}

// ── Network resolution ──────────────────────────────────

for (const [name, env, network, warns] of [
  ['a Nile TronGrid URL', { TL_TRONGRID_URL: 'https://nile.trongrid.io' }, 'tron:nile', false],
  ['a Shasta TronGrid URL', { TL_TRONGRID_URL: 'https://api.shasta.trongrid.io' }, 'tron:shasta', false],
  ['the official mainnet TronGrid URL', { TL_TRONGRID_URL: 'https://api.trongrid.io' }, 'tron:mainnet', false],
  [
    'a mainnet TronGrid URL even when another service points at Nile',
    { TL_TRONGRID_URL: 'https://api.trongrid.io', TL_GASFREE_BASE_URL: 'https://open-test.gasfree.io/nile/' },
    'tron:mainnet',
    false,
  ],
  ['the GasFree URL when no TronGrid URL is set', { TL_GASFREE_BASE_URL: 'https://open-test.gasfree.io/nile/' }, 'tron:nile', false],
  ['a mainnet multisig URL alone', { TL_MULTISIG_BASE_URL: 'https://api.walletadapter.org' }, 'tron:mainnet', false],
  ['an unrecognised TronGrid URL (assumes mainnet, with a warning)', { TL_TRONGRID_URL: 'http://10.0.0.5:8090' }, 'tron:mainnet', true],
  ['TL_NETWORK over an unrecognised TronGrid URL', { TL_TRONGRID_URL: 'http://10.0.0.5:8090', TL_NETWORK: 'Shasta' }, 'tron:shasta', false],
  ['TL_NETWORK over the URL keyword', { TL_TRONGRID_URL: 'https://nile.trongrid.io', TL_NETWORK: 'mainnet' }, 'tron:mainnet', false],
  ['no configuration', {}, 'tron:mainnet', false],
]) {
  test(`network is resolved from ${name}`, () => {
    const log = startupLog(env);
    assert.match(log, new RegExp(`Network: ${network}\\n`));
    assert.equal(/could not detect the network/.test(log), warns);
  });
}

test('TL_NETWORK that contradicts the TronGrid URL is used, with a warning', () => {
  const log = startupLog({ TL_TRONGRID_URL: 'https://nile.trongrid.io', TL_NETWORK: 'mainnet' });
  assert.match(log, /Network: tron:mainnet\n/);
  assert.match(log, /WARNING: TL_NETWORK=mainnet but TL_TRONGRID_URL looks like nile/);
});

test('a service URL that is no https URL (or http to this machine or a private network) stops the server at startup', () => {
  assert.match(startupLog({ TL_TRONGRID_URL: 'nile.trongrid.io' }), /Fatal error: Invalid TL_TRONGRID_URL: must be an https URL/);
  // plain http over the internet: the answers (and the transactions built) could be changed on the way
  assert.match(startupLog({ TL_TRONGRID_URL: 'http://nile.trongrid.io' }), /Fatal error: Invalid TL_TRONGRID_URL: must be an https URL \(http only for this machine or a private network address\)/);
  assert.match(startupLog({ TL_MULTISIG_BASE_URL: 'http://8.8.8.8' }), /Fatal error: Invalid TL_MULTISIG_BASE_URL/);
  // the error does not repeat the value: a URL may carry an API key
  assert.doesNotMatch(startupLog({ TL_TRONGRID_URL: 'http://example.com/SECRETKEY123' }), /SECRETKEY123/);
  // a key in a valid URL's path is not logged either (an MCP client keeps the log)
  const log = startupLog({ TL_TRONGRID_URL: 'https://nile.example.com/APIKEY987/' });
  assert.match(log, /On-chain mode enabled: https:\/\/nile\.example\.com\n/);
  assert.doesNotMatch(log, /APIKEY987/);
  // A user name or password in it would be quoted by fetch in every error; a query or fragment would
  // swallow the paths added to it (each request going to the wrong address). Refused, without repeating them
  for (const [url, secret] of [['https://user:PASSWORD321@nile.example.com', 'PASSWORD321'], ['https://USERNAME321@nile.example.com', 'USERNAME321'],
    ['https://nile.example.com/?token=QUERYKEY654', 'QUERYKEY654'], ['https://nile.example.com/#FRAGMENT654', 'FRAGMENT654'],
    // (an empty query or fragment too: "/rpc?" + "/wallet/…" is a request to "/rpc")
    ['https://nile.example.com/rpc?', 'NOTHING-TO-HIDE'], ['https://nile.example.com/rpc#', 'NOTHING-TO-HIDE'], ['http://127.0.0.1:8090/rpc?', 'NOTHING-TO-HIDE']]) {
    const refused = startupLog({ TL_TRONGRID_URL: url });
    assert.match(refused, /Fatal error: Invalid TL_TRONGRID_URL: must be a base URL without user name, password, query \(\?…\) or fragment/, url);
    assert.doesNotMatch(refused, new RegExp(secret), url);
  }
  // the API key is sent as a header: one that could not be is refused at startup, not quoted by a failed request later
  for (const key of ['KEY-ONE\nKEY-TWO', 'KEY WITH SPACES', 'k\u00e9y']) {
    const refused = startupLog({ TL_TRONGRID_URL: 'https://nile.trongrid.io', TL_TRONGRID_API_KEY: key });
    assert.match(refused, /Fatal error: Invalid TL_TRONGRID_API_KEY: must be one line/, JSON.stringify(key));
    assert.doesNotMatch(refused, /KEY-ONE|KEY-TWO|WITH SPACES|k\u00e9y/);
  }
  assert.doesNotMatch(startupLog({ TL_TRONGRID_URL: 'https://nile.trongrid.io', TL_TRONGRID_API_KEY: ' 6f1d2c3b-aaaa-bbbb-cccc-0123456789ab ' }), /Fatal error/);
  for (const own of ['http://127.0.0.1:8090', 'http://localhost:8090', 'http://192.168.1.20:8090', 'http://172.20.0.3:8090']) {
    assert.doesNotMatch(startupLog({ TL_TRONGRID_URL: own }), /Fatal error/, own);
  }
});

test('a mainnet TronGrid URL with another TL_NETWORK is warned about, like the other mismatches', () => {
  const log = startupLog({ TL_TRONGRID_URL: 'https://api.trongrid.io', TL_NETWORK: 'nile' });
  assert.match(log, /WARNING: TL_NETWORK=nile but TL_TRONGRID_URL looks like mainnet/);
});

test('invalid TL_MODE and TL_SLOW_MO stop the server at startup', () => {
  assert.match(startupLog({ TL_MODE: 'test' }), /Fatal error: Invalid TL_MODE: "test"/);
  assert.match(startupLog({ TL_SLOW_MO: 'abc' }), /Fatal error: Invalid TL_SLOW_MO: "abc"/);
});

test('TL_HEADLESS is true or false, in any case; a multisig credential left blank is one not set', () => {
  assert.match(startupLog({ TL_HEADLESS: '1' }), /Fatal error: Invalid TL_HEADLESS: "1"\. Must be true or false/);
  assert.doesNotMatch(startupLog({ TL_HEADLESS: ' TRUE ' }), /Fatal error/);
  const blank = startupLog({ TL_MULTISIG_BASE_URL: 'https://multisig.example', TL_MULTISIG_SECRET_ID: 'TEST', TL_MULTISIG_SECRET_KEY: '  ', TL_MULTISIG_CHANNEL: 'test' });
  assert.match(blank, /WARNING: the multisig tools are off: TL_MULTISIG_SECRET_KEY is not set/);
  assert.doesNotMatch(blank, /MultiSig enabled/);
});

test('an invalid TL_NETWORK stops the server at startup', () => {
  assert.match(
    startupLog({ TL_NETWORK: 'testnet' }),
    /Fatal error: Invalid TL_NETWORK: "testnet"\. Must be one of: mainnet, nile, shasta/,
  );
});

for (const value of ['10', '301', '60.5', 'abc']) {
  test(`TL_CONFIRM_TIMEOUT=${value} stops the server at startup`, () => {
    assert.match(
      startupLog({ TL_TRONGRID_URL: 'https://nile.trongrid.io', TL_CONFIRM_TIMEOUT: value }),
      /Fatal error: Invalid TL_CONFIRM_TIMEOUT/,
    );
  });
}

for (const value of ['100', '0', '0.005', '-1', 'abc', '50.1']) {
  test(`TL_SWAP_MAX_SLIPPAGE=${value} stops the server at startup`, () => {
    assert.match(
      startupLog({ TL_TRONGRID_URL: 'https://nile.trongrid.io', TL_SWAP_MAX_SLIPPAGE: value }),
      /Fatal error: Invalid TL_SWAP_MAX_SLIPPAGE/,
    );
  });
}

// ── Tools ───────────────────────────────────────────────

async function withClient(env, run) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [SERVER], env: serverEnv(env), stderr: 'ignore' }),
  );
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

const callTool = async (client, name, args = {}) =>
  JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);

test('the tool list exposes wallet connect and hides what the TronLink wallet cannot do', async () => {
  await withClient({ TL_TRONGRID_URL: 'https://nile.trongrid.io', TL_GASFREE_BASE_URL: 'https://open-test.gasfree.io/nile/' }, async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    assert.ok(names.includes('tl_wallet_connect'));
    assert.ok(names.includes('tl_chain_send'));
    assert.ok(names.includes('tl_chain_setup_multisig'));
    assert.ok(names.includes('tl_chain_create_multisig_tx'));

    for (const removed of ['tl_wallet_list', 'tl_wallet_create', 'tl_wallet_set_active', 'tl_chain_sign_multisig_tx', 'tl_gasfree_send', 'tl_gasfree_get_account', 'tl_gasfree_get_transactions']) {
      assert.ok(!names.includes(removed), `${removed} should not be listed`);
    }

    // No tool or parameter should still describe handling a private key or mnemonic, or the removed import flow
    for (const tool of (await client.listTools()).tools) {
      const texts = [tool.description, ...Object.values(tool.inputSchema.properties ?? {}).map((p) => p.description ?? '')];
      for (const text of texts) {
        assert.doesNotMatch(text, /private key|mnemonic|import_wallet/i, `${tool.name} still mentions it: ${text}`);
      }
    }
  });
});

test('core tool inputs are validated against the core schemas', async () => {
  await withClient({ TL_TRONGRID_URL: 'https://nile.trongrid.io' }, async (client) => {
    const missing = await callTool(client, 'tl_chain_send', { amount: '1' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'TL_INVALID_INPUT');
    assert.match(missing.error.message, /"to"/);

    const wrongType = await callTool(client, 'tl_chain_stake', { action: 'freeze', amount_trx: '1' });
    assert.equal(wrongType.error.code, 'TL_INVALID_INPUT');

    const badEnum = await callTool(client, 'tl_chain_stake', { action: 'burn', amount_trx: 1 });
    assert.equal(badEnum.error.code, 'TL_INVALID_INPUT');

    // a misspelt field is refused, not ignored (it would otherwise read as "no address": the wallet's own account)
    const misspelt = await callTool(client, 'tl_chain_get_account', { addr: 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr' });
    assert.equal(misspelt.error.code, 'TL_INVALID_INPUT');
    assert.match(misspelt.error.message, /addr/);
  });
});

test('swap amounts are described in the smallest unit', async () => {
  await withClient({ TL_TRONGRID_URL: 'https://nile.trongrid.io' }, async (client) => {
    const tools = (await client.listTools()).tools;
    for (const name of ['tl_chain_swap', 'tl_chain_swap_v3']) {
      const { properties } = tools.find((tool) => tool.name === name).inputSchema;
      assert.match(properties.amount.description, /smallest unit: SUN for TRX/);
      assert.match(properties.slippage.description, /default: 0\.5/);
    }
    const v3 = tools.find((tool) => tool.name === 'tl_chain_swap_v3').inputSchema;
    assert.match(v3.properties.fee_tier.description, /hundredths of a basis point: 100 \(0\.01%\)/);
    const send = tools.find((tool) => tool.name === 'tl_chain_send').inputSchema;
    assert.match(send.properties.memo.description, /Not supported yet/);
  });
});

test('batch tools accept at most 20 items per call, and a huge malformed batch gets a short answer', async () => {
  await withClient({}, async (client) => {
    const steps = Array.from({ length: 21 }, () => ({ tool: 'get_context', input: {} }));
    const response = await callTool(client, 'tl_run_steps', { steps });
    assert.equal(response.error.code, 'TL_INVALID_INPUT');
    assert.match(response.error.message, /steps lists 21 items; at most 20/);

    const malformed = await client.callTool({ name: 'tl_run_steps', arguments: { steps: Array.from({ length: 20000 }, () => ({})) } });
    assert.ok(malformed.content[0].text.length < 1000, `answer is ${malformed.content[0].text.length} chars`);
    assert.match(JSON.parse(malformed.content[0].text).error.message, /steps lists 20000 items/);
  });
});

test('an invalid call reports at most 10 input problems', async () => {
  await withClient({}, async (client) => {
    const response = await callTool(client, 'tl_run_steps', { steps: Array.from({ length: 20 }, () => ({})) });
    assert.equal(response.error.code, 'TL_INVALID_INPUT');
    assert.equal(response.error.details.issues.length, 10);
    assert.match(response.error.message, /\(and 30 more problems\)$/);
  });
});

test('batch steps go through the same validation and routing as direct calls', async () => {
  await withClient({ TL_TRONGRID_URL: 'https://nile.trongrid.io' }, async (client) => {
    const response = await callTool(client, 'tl_run_steps', {
      steps: [{ tool: 'chain_swap', input: { action: 'execute', from_token: 'TRX', to_token: 'TRX' } }],
    });
    // A batch with a failed step is a failure, with the step results kept
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'TL_BATCH_STEP_FAILED');
    assert.match(response.error.message, /^Step 1 of 1 \(chain_swap\) failed, so the batch stopped there: Invalid input/);
    assert.equal(response.error.details.stoppedAtStep, 1);
    // core would have run the step unvalidated; here the missing amount is caught first
    assert.match(response.error.details.results[0].error, /^Invalid input: .*"amount"/);

    const nested = await callTool(client, 'tl_run_steps', {
      steps: [{ tool: 'run_steps', input: { steps: [{ tool: 'get_context', input: {} }] } }],
    });
    assert.match(nested.error.details.results[0].error, /run_steps cannot be nested/);

    // Without stopOnError every step runs; the batch still fails if one did
    const mixed = await callTool(client, 'tl_run_steps', {
      steps: [{ tool: 'get_context', input: {} }, { tool: 'run_steps', input: { steps: [] } }, { tool: 'get_context', input: {} }],
      stopOnError: false,
    });
    assert.equal(mixed.ok, false);
    assert.match(mixed.error.message, /^1 of 3 steps failed; the first was step 2 \(run_steps\)/);
    assert.deepEqual(mixed.error.details.results.map((step) => step.ok), [true, false, true]);

    const fine = await callTool(client, 'tl_run_steps', { steps: [{ tool: 'get_context', input: {} }] });
    assert.equal(fine.ok, true);
    assert.equal(fine.result.completed, 1);
  });
});

test('launching with a fixture or a local chain is refused, and the tool says so', async () => {
  await withClient({ TL_TRONGRID_URL: 'https://nile.trongrid.io' }, async (client) => {
    for (const args of [{ fixture: 'default' }, { fixtureData: {} }, { startChain: true }]) {
      const response = await callTool(client, 'tl_launch', args);
      assert.equal(response.error?.code, 'TL_INVALID_INPUT', JSON.stringify(args));
      assert.match(response.error.message, /fixture, fixtureData and startChain are not supported/);
    }
    const { tools } = await client.listTools();
    const launch = tools.find((tool) => tool.name === 'tl_launch');
    assert.match(launch.description, /fixtures are not supported/);
    assert.match(launch.inputSchema.properties.fixture.description, /Not supported/);
  });
});

test('the contract seeding tools, which need a local chain, are hidden and say why when called', async () => {
  await withClient({ TL_TRONGRID_URL: 'https://nile.trongrid.io' }, async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ['tl_seed_contract', 'tl_seed_contracts', 'tl_get_contract_address', 'tl_list_contracts']) {
      assert.equal(names.includes(name), false, name);
      const response = await callTool(client, name, { name: 'trc20', names: ['trc20'] });
      assert.equal(response.error?.code, 'TL_CAPABILITY_NOT_AVAILABLE', name);
      assert.match(response.error.message, /Contract seeding is not supported/);
    }
    assert.equal(names.length, 45);
  });
});

test('calling the hidden multisig signing tool reports that it is not supported', async () => {
  await withClient({ TL_TRONGRID_URL: 'https://nile.trongrid.io' }, async (client) => {
    const response = await callTool(client, 'tl_chain_sign_multisig_tx', { transaction: { txID: 'ab' } });
    assert.equal(response.ok, false);
    assert.match(response.error.message, /Multisig signing is not supported yet\./);
  });
});

test('calling a hidden GasFree tool reports that GasFree is not supported, even inside a batch', async () => {
  await withClient({ TL_GASFREE_BASE_URL: 'https://open-test.gasfree.io/nile/' }, async (client) => {
    const send = await callTool(client, 'tl_gasfree_send', {
      to: 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr',
      amount: '1',
      contract_address: 'TF17BgPaZYbz8oxbjhriubPDsA7ArKoLX3',
    });
    assert.equal(send.ok, false);
    assert.match(send.error.message, /GasFree is not supported yet/);

    const batch = await callTool(client, 'tl_run_steps', { steps: [{ tool: 'gasfree_get_account', input: {} }] });
    assert.match(batch.error.details.results[0].error, /GasFree is not supported yet/);
  });
});

test('a batch stops running steps once the client cancels it, even with stopOnError false', async () => {
  // A node that answers slowly, so the client cancels while the first step is running
  let requests = 0;
  const node = createServer((req, res) => {
    requests++;
    setTimeout(() => res.end('{}'), 500);
  });
  await new Promise((resolve) => node.listen(0, '127.0.0.1', resolve));
  try {
    await withClient({ TL_TRONGRID_URL: `http://127.0.0.1:${node.address().port}`, TL_NETWORK: 'nile' }, async (client) => {
      const step = { tool: 'chain_get_account', input: { address: 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr' } };
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 200);
      await assert.rejects(client.callTool(
        { name: 'tl_run_steps', arguments: { steps: Array(5).fill(step), stopOnError: false } },
        undefined,
        { signal: controller.signal },
      ));
      await new Promise((resolve) => setTimeout(resolve, 2000));
    });
    // getaccount + getaccountresource for the first step only
    assert.ok(requests <= 2, `${requests} node requests after the cancel`);
  } finally {
    node.close();
  }
});

test('on-chain tools without TL_TRONGRID_URL explain what to set, without mentioning a private key variable', async () => {
  await withClient({}, async (client) => {
    const response = await callTool(client, 'tl_chain_get_account');
    assert.equal(response.ok, false);
    assert.match(response.error.message, /Set TL_TRONGRID_URL/);
    assert.doesNotMatch(response.error.message, /TL_CHAIN_PRIVATE_KEY/);
  });
});

// ── Shutdown ────────────────────────────────────────────

test('the server exits when the client closes stdin, even with a connection keeping it busy', async () => {
  // An open multisig WebSocket keeps the process alive, as the approval server does
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => wss.once('listening', resolve));
  const child = spawn(process.execPath, [SERVER], {
    env: serverEnv({
      TL_MULTISIG_BASE_URL: `http://127.0.0.1:${wss.address().port}`,
      TL_MULTISIG_SECRET_ID: 'TEST',
      TL_MULTISIG_SECRET_KEY: 'TESTTESTTEST',
      TL_MULTISIG_CHANNEL: 'test',
    }),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  try {
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    const answered = async (id) => {
      for (let i = 0; i < 100 && !output.includes(`"id":${id}`); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(output.includes(`"id":${id}`), `no answer to request ${id}`);
    };
    const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
    await answered(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tl_multisig_connect_ws', arguments: { address: 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr' } } });
    await answered(2);
    assert.match(output, /\\"connected\\":true/);

    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    child.stdin.end(); // the client goes away without sending a signal
    const code = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('still running'), 10_000))]);
    assert.equal(code, 0);
  } finally {
    child.kill('SIGKILL');
    for (const client of wss.clients) client.terminate();
    wss.close();
  }
});

test('a multisig connection is kept when another address is refused, and one the client gave up on does not stay open', async () => {
  const wss = new WebSocketServer({ noServer: true });
  const service = createServer();
  let hold = false;
  let release;
  let held;
  const subscribed = new Map();
  service.on('upgrade', (req, socket, head) => {
    const accept = () => wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => subscribed.set(ws, JSON.parse(data).address));
      ws.on('close', () => subscribed.delete(ws));
    });
    if (hold) { release = accept; held(); } else accept();
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'test', version: '0' });
  const until = async (done) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    return done();
  };
  const A = 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr';
  const B = 'TE1T2K12pGx6fHhQLvuZC5vNYGcEDPfaGg';
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      env: serverEnv({ TL_MULTISIG_BASE_URL: `http://127.0.0.1:${service.address().port}`, TL_MULTISIG_SECRET_ID: 'TEST', TL_MULTISIG_SECRET_KEY: 'TESTTESTTEST', TL_MULTISIG_CHANNEL: 'test' }),
      stderr: 'ignore',
    }));
    const connect = (address, options) => client.callTool({ name: 'tl_multisig_connect_ws', arguments: { address } }, undefined, options)
      .then((answer) => JSON.parse(answer.content[0].text));
    assert.equal((await connect(A)).ok, true);
    assert.ok(await until(() => [...subscribed.values()].includes(A)));
    const refused = await connect('not-an-address');
    assert.equal(refused.ok, false);
    assert.match(refused.error.message, /left as it was/);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([...subscribed.values()], [A]);
    // the client gives up while the service has not answered yet
    hold = true;
    const reached = new Promise((resolve) => { held = resolve; });
    const controller = new AbortController();
    const gaveUp = connect(B, { signal: controller.signal }).catch((error) => error);
    await reached;
    controller.abort();
    await gaveUp;
    await client.listTools(); // (the cancellation has reached the server)
    release();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([...subscribed.values()], []);
  } finally {
    await client.close();
    for (const ws of wss.clients) ws.terminate();
    service.closeAllConnections();
    service.close();
  }
});

test('a multisig transaction is submitted as it was given, memo and all', async () => {
  let received;
  const service = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received = JSON.parse(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 0, message: 'OK' }));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => service.once('listening', resolve));
  const transaction = {
    txID: 'ab'.repeat(32),
    raw_data: {
      ref_block_bytes: '0001',
      ref_block_hash: '0102030405060708',
      expiration: Date.now() + 3_600_000, // (one that has expired is not submitted)
      timestamp: 0,
      data: '6d656d6f', // a memo: part of what the co-signers signed
      contract: [{ type: 'TransferContract', parameter: { value: {}, type_url: 'type.googleapis.com/protocol.TransferContract' } }],
    },
    raw_data_hex: '0a02',
    signature: ['ab'],
  };
  try {
    await withClient({
      TL_MULTISIG_BASE_URL: `http://127.0.0.1:${service.address().port}`,
      TL_MULTISIG_SECRET_ID: 'TEST', TL_MULTISIG_SECRET_KEY: 'TESTTESTTEST', TL_MULTISIG_CHANNEL: 'test',
    }, async (client) => {
      const response = await callTool(client, 'tl_multisig_submit_tx', { address: 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr', transaction });
      assert.equal(response.ok, true, JSON.stringify(response));
      assert.deepEqual(received.transaction, transaction);
    });
  } finally {
    service.close();
  }
});

test('a network is told from a whole name in the node\'s address, not from letters within another word or a key', () => {
  assert.match(startupLog({ TL_TRONGRID_URL: 'https://juvenile-node.example.com/v1/k3ynile99' }), /could not detect the network/);
  assert.match(startupLog({ TL_TRONGRID_URL: 'https://node.example.com/nile/' }), /Network: tron:nile\n/);
});

test('a tab tool without the tab it is for, and a wait that no timer can hold, are refused before they run', async () => {
  await withClient({}, async (client) => {
    for (const tool of ['tl_close_tab', 'tl_switch_to_tab']) {
      for (const input of [{}, { urlPattern: ' ' }]) {
        assert.match((await callTool(client, tool, input)).error.message, /needs the tab it is for/);
      }
    }
    for (const timeout of [0, -1, 0.5, 3e9]) {
      assert.match((await callTool(client, 'tl_evaluate', { script: '1', timeout })).error.message, /timeout must be a whole number of milliseconds/);
    }
  });
});
