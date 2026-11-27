import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';

import { TronLinkMultiSigCapability } from '../dist/capabilities/multisig.js';

const B = 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr';

/** A local multisig service that accepts WebSocket connections. */
async function wsService() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => wss.once('listening', resolve));
  const received = [];
  wss.on('connection', (socket) => socket.on('message', (data) => received.push(JSON.parse(data.toString()))));
  return {
    baseURL: `http://127.0.0.1:${wss.address().port}`,
    wss,
    received,
    close: () => new Promise((resolve) => {
      for (const client of wss.clients) client.terminate();
      wss.close(resolve);
    }),
  };
}

/** A server that accepts connections but never completes the WebSocket handshake. */
async function silentService() {
  const server = http.createServer(() => {}).listen(0, '127.0.0.1');
  server.on('upgrade', () => {}); // never answers the upgrade either
  // Sockets handed to 'upgrade' are no longer tracked by the server, so track them here
  const sockets = new Set();
  server.on('connection', (socket) => sockets.add(socket));
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    baseURL: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

const capability = (baseURL, wsConnectTimeoutMs = 200) =>
  new TronLinkMultiSigCapability({ baseURL, secretId: 'TEST', secretKey: 'TESTTESTTEST', channel: 'test', wsConnectTimeoutMs });

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('connects, subscribes the address, forwards messages, and disconnects', async () => {
  const service = await wsService();
  try {
    const cap = capability(service.baseURL, 2000);
    const pushed = [];
    await cap.connectWebSocket(B, (tx) => pushed.push(tx));
    assert.equal(cap.isWebSocketConnected(), true);

    await settle();
    assert.deepEqual(service.received, [{ address: B, version: 'v1' }]);
    for (const client of service.wss.clients) client.send(JSON.stringify({ hash: 'abc' }));
    await settle();
    assert.deepEqual(pushed, [{ hash: 'abc' }]);

    cap.disconnectWebSocket();
    assert.equal(cap.isWebSocketConnected(), false);
  } finally {
    await service.close();
  }
});

test('an invalid address is rejected before connecting', async () => {
  await assert.rejects(capability('http://127.0.0.1:1').connectWebSocket('nope', () => {}), /Invalid address/);
});

test('a service that never completes the handshake fails after the timeout instead of hanging', async () => {
  const service = await silentService();
  try {
    const cap = capability(service.baseURL, 200);
    // Race our own timer so a missing timeout fails the test instead of hanging it
    const outcome = await Promise.race([
      cap.connectWebSocket(B, () => {}).then(() => 'connected', (error) => error),
      new Promise((resolve) => setTimeout(() => resolve('still waiting after 3s'), 3000)),
    ]);
    assert.ok(outcome instanceof Error, `expected a timeout error, got: ${outcome}`);
    assert.match(outcome.message, /did not connect within 0\.2 seconds|handshake has timed out/);
    assert.equal(cap.isWebSocketConnected(), false);
    cap.disconnectWebSocket();
  } finally {
    service.close();
  }
});

test('a service that drops the connection during the handshake fails cleanly', async () => {
  const server = http.createServer().listen(0, '127.0.0.1');
  server.on('upgrade', (_req, socket) => socket.destroy());
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const cap = capability(`http://127.0.0.1:${server.address().port}`, 2000);
    await assert.rejects(cap.connectWebSocket(B, () => {}));
    assert.equal(cap.isWebSocketConnected(), false);
  } finally {
    server.close();
  }
});

test('connecting again while a connection is still being made replaces it', async () => {
  const silent = await silentService();
  const service = await wsService();
  try {
    const cap = capability(silent.baseURL, 5000);
    const first = cap.connectWebSocket(B, () => {});
    cap.config.baseURL = service.baseURL; // the second attempt goes to a working service
    const second = cap.connectWebSocket(B, () => {});

    await assert.rejects(first, /closed before|was closed before the connection was established/);
    await second;
    await settle();
    assert.equal(cap.isWebSocketConnected(), true);
    cap.disconnectWebSocket();
  } finally {
    silent.close();
    await service.close();
  }
});

test('the closing of a replaced connection does not mark the new one as disconnected', async () => {
  const service = await wsService();
  try {
    const cap = capability(service.baseURL, 2000);
    await cap.connectWebSocket(B, () => {});
    await cap.connectWebSocket(B, () => {}); // closes the first one
    await settle(); // let the first socket's close event arrive
    assert.equal(cap.isWebSocketConnected(), true);
    assert.equal(service.wss.clients.size, 1);
    cap.disconnectWebSocket();
  } finally {
    await service.close();
  }
});

test('a connection closed by the service is reported as disconnected', async () => {
  const service = await wsService();
  try {
    const cap = capability(service.baseURL, 2000);
    await cap.connectWebSocket(B, () => {});
    for (const client of service.wss.clients) client.close();
    await settle();
    assert.equal(cap.isWebSocketConnected(), false);
  } finally {
    await service.close();
  }
});

/** A local multisig service answering every request with the same JSON body. */
async function jsonService(body) {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { baseURL: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('an error the service reports with HTTP 200 is passed on, not read as an empty result', async () => {
  const service = await jsonService({ code: 401, message: 'Bad Address' });
  try {
    const cap = capability(service.baseURL);
    const reported = /Multisig service error 401: Bad Address/;
    await assert.rejects(cap.queryAuth(B), reported);
    await assert.rejects(cap.queryTransactionList({ address: B, start: 0, limit: 10, state: 255 }), reported);
    await assert.rejects(cap.submitTransaction({ address: B, transaction: {} }), reported);
  } finally {
    service.close();
  }
});

test('a successful answer is returned as it is', async () => {
  const service = await jsonService({ code: 0, message: 'OK', data: [] });
  try {
    assert.deepEqual(await capability(service.baseURL).queryAuth(B), { code: 0, message: 'OK', data: [] });
  } finally {
    service.close();
  }
});

test('an address that is no TRON address is refused before the service is asked', async () => {
  const cap = capability('http://127.0.0.1:1');
  await assert.rejects(cap.queryAuth('bad'), /Invalid address: "bad"/);
  await assert.rejects(cap.queryTransactionList({ address: 'bad', start: 0, limit: 10, state: 255 }), /Invalid address/);
});

test('a transaction is kept for signing no longer than it can be broadcast, and not at all once it has expired', async () => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { bodies.push(JSON.parse(body)); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ code: 0, message: 'ok' })); });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const cap = capability(`http://127.0.0.1:${server.address().port}`);
    const inAnHour = Date.now() + 3600_000;
    const tx = (expiration) => ({ raw_data: { expiration } });
    await cap.submitTransaction({ address: B, transaction: tx(inAnHour) });
    assert.equal(bodies.at(-1).expire_time, inAnHour); // not 24 hours, for a transaction that lasts one
    await cap.submitTransaction({ address: B, transaction: tx(inAnHour), expire_time: inAnHour + 86_400_000 });
    assert.equal(bodies.at(-1).expire_time, inAnHour);
    await cap.submitTransaction({ address: B, transaction: tx(inAnHour), expire_time: inAnHour - 60_000 });
    assert.equal(bodies.at(-1).expire_time, inAnHour - 60_000);
    const sent = bodies.length;
    // a time asked for that has passed (or is none) would hand the service a transaction it shows to no one
    for (const passed of [Date.now() - 1000, 0, -1]) {
      await assert.rejects(cap.submitTransaction({ address: B, transaction: tx(inAnHour), expire_time: passed }), /has passed already.*was not submitted for signing/);
    }
    for (const none of [0, -1, 'soon']) {
      await assert.rejects(cap.submitTransaction({ address: B, transaction: tx(none) }), /The transaction expired at .*it was not submitted for signing/);
    }
    await assert.rejects(cap.submitTransaction({ address: B, transaction: tx(Date.now() - 120_000) }), /The transaction expired at .*it was not submitted for signing/);
    assert.equal(bodies.length, sent);
  } finally {
    server.close();
  }
});
