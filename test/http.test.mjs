import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { fetchWithTimeout } from '../dist/capabilities/http.js';

/** A server that accepts connections; `respond` decides what (if anything) it sends. */
async function serve(respond) {
  const server = http.createServer(respond).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test('a server that never answers fails with a clear message instead of hanging', async () => {
  const server = await serve(() => {});
  try {
    const started = Date.now();
    await assert.rejects(fetchWithTimeout('TronGrid POST /x', server.url, {}, 200), /^Error: TronGrid POST \/x did not answer within 0\.2 seconds$/);
    assert.ok(Date.now() - started < 2000);
  } finally {
    server.close();
  }
});

test('a server that sends headers but stalls the body also times out', async () => {
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"partial":');
  });
  try {
    const response = await fetchWithTimeout('TronGrid GET /y', server.url, {}, 200);
    await assert.rejects(response.json());
  } finally {
    server.close();
  }
});

test('a normal answer comes through unchanged', async () => {
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  try {
    const response = await fetchWithTimeout('TronGrid GET /z', server.url);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    server.close();
  }
});

test('an error of fetch itself does not quote the URL or a header it was given', async () => {
  // fetch refuses a URL with credentials, and a header value with a line break — quoting each in its error
  await assert.rejects(fetchWithTimeout('TronGrid POST /wallet/getaccount', 'https://user:SECRET-PASSWORD@nile.example.com/wallet/getaccount'), (error) => {
    assert.match(error.message, /^TronGrid POST \/wallet\/getaccount could not be sent: /);
    assert.doesNotMatch(error.message, /SECRET-PASSWORD/);
    return true;
  });
  await assert.rejects(fetchWithTimeout('TronGrid GET /x', 'https://nile.example.com/x', { headers: { 'TRON-PRO-API-KEY': 'SECRET-KEY\nSECOND-LINE' } }), (error) => {
    assert.doesNotMatch(error.message, /SECRET-KEY|SECOND-LINE/);
    return true;
  });
});
