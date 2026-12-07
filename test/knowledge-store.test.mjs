import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { RedactingKnowledgeStore, redactToolInput, withFinalOutcome, withToolInput } from '../dist/knowledge-store.js';

test('typed text, clipboard text and scripts are not recorded', () => {
  assert.deepEqual(redactToolInput({ selector: '#password', text: 'hunter2' }), {
    selector: '#password',
    text: '[REDACTED 7 chars]',
  });
  assert.deepEqual(redactToolInput({ script: 'document.title' }), { script: '[REDACTED 14 chars]' });
});

test('secrets are redacted in nested inputs such as batched steps', () => {
  const input = {
    steps: [
      { tool: 'tl_type', input: { selector: 'input', text: 'my wallet password' } },
      { tool: 'tl_click', input: { selector: '#confirm' } },
      { tool: 'tl_set_context', input: { walletPassword: 'p4ss', notes: { seedPhrase: 'x' } } },
    ],
  };
  assert.deepEqual(redactToolInput(input), {
    steps: [
      { tool: 'tl_type', input: { selector: 'input', text: '[REDACTED 18 chars]' } },
      { tool: 'tl_click', input: { selector: '#confirm' } },
      { tool: 'tl_set_context', input: { walletPassword: '[REDACTED]', notes: { seedPhrase: '[REDACTED]' } } },
    ],
  });
});

test('values that look like keys or recovery phrases are redacted wherever they appear', () => {
  const key = 'a'.repeat(64);
  const phrase = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  assert.deepEqual(redactToolInput({ note: key, other: `0x${key}`, words: phrase }), {
    note: '[REDACTED]',
    other: '[REDACTED]',
    words: '[REDACTED]',
  });
});

test('transaction and block hashes are kept, though they look like keys', () => {
  const id = 'f73d19b8d3127dd06308681d68b01aeff60401ce3a8861396814d1e20452c22b';
  const input = { tx_id: id, transaction: { txID: id, raw_data: { ref_block_hash: '8d63bc5f049bbbdd' } } };
  assert.deepEqual(redactToolInput(input), input);
  // The same value under any other name is treated as a possible key
  assert.deepEqual(redactToolInput({ note: id }), { note: '[REDACTED]' });
});

test('ordinary inputs are recorded unchanged', () => {
  const input = { to: 'TE1T2K12pGx6fHhQLvuZC5vNYGcEDPfaGg', amount: '1', tx_id: 'ab'.repeat(16), url: 'https://example.com' };
  assert.deepEqual(redactToolInput(input), input);
});

test('recorded steps are redacted on disk and readable only by the user', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const store = new RedactingKnowledgeStore(dir);
    const file = await store.recordStep({
      sessionId: 's1',
      context: 'prod',
      tool: { name: 'tl_type', input: { selector: 'input', text: 'secret-password' } },
      timing: { startedAt: '', completedAt: '', durationMs: 0 },
      outcome: { ok: true },
    });
    const written = await readFile(file, 'utf8');
    assert.doesNotMatch(written, /secret-password/);
    assert.match(written, /REDACTED 15 chars/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, 's1', 'steps'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(dir, 's1'))).mode & 0o777, 0o700);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a typed password quoted in the error message or observation is redacted there too', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const store = new RedactingKnowledgeStore(dir);
    const file = await store.recordStep({
      sessionId: 's1',
      context: 'prod',
      tool: { name: 'tl_type', input: { selector: '#password', text: 'Fake-Pass-123' } },
      timing: { startedAt: '', completedAt: '', durationMs: 0 },
      outcome: { ok: false, errorCode: 'TL_TYPE_FAILED', errorMessage: 'locator.fill("Fake-Pass-123"): Timeout 5000ms exceeded' },
      observation: { notes: ['typed Fake-Pass-123'] },
    });
    const written = await readFile(file, 'utf8');
    assert.doesNotMatch(written, /Fake-Pass-123/);
    assert.match(written, /locator\.fill\(\\"\[REDACTED\]\\"\): Timeout/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('typed text that also appears in the session id, tool name or screenshot path leaves those intact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const store = new RedactingKnowledgeStore(dir);
    const file = await store.recordStep({
      sessionId: 'tl-1763012345',
      context: 'prod',
      tool: { name: 'tl_type', input: { selector: '#amount', text: '1763' } },
      timing: { startedAt: '', completedAt: '', durationMs: 0 },
      outcome: { ok: false, errorMessage: 'locator.fill("1763"): Timeout' },
      artifacts: { screenshotPath: 'test-artifacts/screenshots/tl-1763012345-1.png' },
    });
    assert.equal(dirname(file), join(dir, 'tl-1763012345', 'steps'));
    assert.match(await readFile(file, 'utf8'), /screenshots\/tl-1763012345-1\.png/);
    assert.match(file, /tl_type\.json$/);
    assert.doesNotMatch(await readFile(file, 'utf8'), /fill\(\\"1763/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a value core already replaced with [REDACTED] is still scrubbed where an error quotes it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const store = new RedactingKnowledgeStore(dir);
    // core redacts "password"-looking values itself, so the store only sees the placeholder
    const file = await withToolInput({ selector: '#pw', text: 'MyPassword1' }, () => store.recordStep({
      sessionId: 's1',
      context: 'prod',
      tool: { name: 'tl_type', input: { selector: '#pw', text: '[REDACTED]' } },
      timing: { startedAt: '', completedAt: '', durationMs: 0 },
      outcome: { ok: false, errorMessage: 'locator.fill("MyPassword1"): Timeout' },
    }));
    assert.doesNotMatch(await readFile(file, 'utf8'), /MyPassword1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a password from a real failed browser fill is redacted, also with a trailing or inner newline', async (t) => {
  const { chromium } = await import('playwright');
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    t.skip('no Playwright Chromium installed');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const page = await browser.newPage();
    await page.setContent('<input id="pw" type="password" disabled>');
    const store = new RedactingKnowledgeStore(dir);
    for (const password of ['Trailing-Pass-1\n', 'Inner\nPass-2', 'Both\nSides-3\n']) {
      // The error as Playwright really produces it: colour codes split the quoted value at each newline
      const errorMessage = await page.locator('#pw').fill(password, { timeout: 300 }).then(() => '', (e) => e.message);
      assert.match(errorMessage, /\u001b\[/, 'the error has terminal codes');
      const input = { selector: '#pw', text: password };
      const file = await withToolInput(input, () => store.recordStep({
        sessionId: 's1',
        context: 'prod',
        tool: { name: 'tl_type', input },
        timing: { startedAt: '', completedAt: '', durationMs: 0 },
        outcome: { ok: false, errorCode: 'TL_TYPE_FAILED', errorMessage },
      }));
      const written = JSON.parse(await readFile(file, 'utf8')).outcome.errorMessage;
      for (const part of password.split('\n').filter(Boolean)) {
        assert.ok(!written.includes(part), `"${part}" of ${JSON.stringify(password)} is left in: ${written.slice(0, 300)}`);
      }
      assert.match(written, /fill\("\[REDACTED\]/);
    }
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('what a field already held is not recorded: an appended password, or the element an error quotes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const store = new RedactingKnowledgeStore(dir);
    const record = async (input, errorMessage, original) => {
      const step = () => store.recordStep({
        sessionId: 's1',
        context: 'prod',
        tool: { name: 'tl_type', input },
        timing: { startedAt: '', completedAt: '', durationMs: 0 },
        outcome: { ok: false, errorCode: 'TL_TYPE_FAILED', errorMessage },
        observation: {},
      });
      return readFile(await (original ? withToolInput(original, step) : step()), 'utf8');
    };
    // Messages as Playwright writes them: the element and the typed text are quoted unescaped
    const failedFill = (element, typed) =>
      `Type failed on selector:#pwd: locator.fill: Timeout 800ms exceeded.\nCall log:\n  - waiting for locator('#pwd').first()\n` +
      `    - locator resolved to ${element}\n    - fill("${typed}")\n  - attempting fill action\n      - element is not editable\n`;

    // One character added to a password: core hands the store a "[REDACTED]" text; the
    // call's own input carries the whole value and what was there before
    for (const held of ['Fake-Pass-123', 'Prefix"PrivateTail9', `a'b"c>d <e f="g" value="Tail7"`]) {
      const written = await record(
        { selector: '#pwd', text: '[REDACTED]', clear: false },
        failedFill(`<input id="pwd" readonly type="password" value="${held}"/>`, `${held}Z`),
        { selector: '#pwd', text: `${held}Z`, value: held, clear: false },
      );
      assert.doesNotMatch(written, /Fake-Pass|PrivateTail9|Tail7/, held);
      assert.match(written, /locator resolved to <input \[element not recorded\]>/);
      assert.match(written, /element is not editable/); // the rest of the message is kept
    }

    // A field holding something this call never mentioned — in its value, or as its text
    for (const element of [
      '<input id="pwd" type="password" value="Other"PrivateTail9"/>',
      '<textarea id="ta" readonly>TextArea"PrivateTail9</textarea>',
      '<textarea>PrivateTail9</textarea>',
      '<div contenteditable="true">PrivateTail9</div>',
    ]) {
      const written = await record({ selector: '#pwd', text: 'x' }, failedFill(element, 'x'));
      assert.doesNotMatch(written, /PrivateTail9/, element);
    }

    // A sentence that only names tags is not an element and stays readable
    const prose = await record(
      { selector: '#b', text: 'x' },
      'locator.fill: Error: Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]',
    );
    assert.match(prose, /is not an <input>, <textarea>, <select> or \[contenteditable\] and does not have a role/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('steps recorded at the same moment each keep their own record, and can all be read back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const store = new RedactingKnowledgeStore(dir);
    const files = await Promise.all([...Array(8)].map((_, i) => store.recordStep({
      sessionId: 'tl-1763012345',
      context: 'prod',
      tool: { name: 'tl_click', input: { selector: `#missing-${i}` } },
      timing: { startedAt: '', completedAt: '', durationMs: 0 },
      outcome: { ok: false, errorMessage: 'Click failed: the element did not appear within 300ms' },
      observation: {},
    })));
    assert.equal(new Set(files).size, 8);
    const steps = await store.getLastSteps(20, 'session', 'tl-1763012345');
    assert.deepEqual(steps.map((step) => step.target).sort(), [...Array(8)].map((_, i) => `#missing-${i}`).sort());
    assert.equal((await stat(files[0])).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a call is recorded once, with the answer its caller got — not the one its handler gave first', async () => {
  const { readdir } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const store = new RedactingKnowledgeStore(dir);
    const step = (name, outcome) => ({
      sessionId: 's1', context: 'prod', tool: { name, input: {} }, timing: { startedAt: '', completedAt: '', durationMs: 0 }, outcome,
    });
    const records = async () => Promise.all((await readdir(join(dir, 's1', 'steps'))).sort().map(async (file) => {
      const { tool, outcome } = JSON.parse(await readFile(join(dir, 's1', 'steps', file), 'utf8'));
      return [tool.name, outcome.ok, outcome.errorMessage ?? null];
    }));
    // core's handler records a success; the server then refuses the read
    const refused = await withFinalOutcome(store, async () => {
      await store.recordStep(step('tl_describe_screen', { ok: true, resultSummary: 'the page' }));
      return { ok: false, error: { code: 'TL_INTERNAL_ERROR', message: 'The page moved on while it was being read' } };
    }, (final) => (final.ok ? undefined : { ok: false, errorCode: final.error.code, errorMessage: final.error.message }));
    assert.equal(refused.ok, false);
    assert.deepEqual(await records(), [['tl_describe_screen', false, 'The page moved on while it was being read']]);
    // the handler's record, then the server's own of another answer: one record, the last
    await withFinalOutcome(store, async () => {
      await store.recordStep(step('tl_navigate', { ok: true }));
      await store.recordStep(step('tl_navigate', { ok: false, errorMessage: 'TronLink went on to "#/guide"' }));
      return { ok: false, error: { message: 'TronLink went on to "#/guide"' } };
    }, () => undefined);
    // an answer left as recorded
    await withFinalOutcome(store, async () => { await store.recordStep(step('tl_get_state', { ok: true })); return { ok: true }; }, () => undefined);
    // a batch's steps are recorded as each ends, not at the batch's end
    await withFinalOutcome(store, async () => {
      await withFinalOutcome(store, async () => { await store.recordStep(step('tl_click', { ok: true })); return { ok: true }; }, () => undefined);
      assert.equal((await records()).at(-1)[0], 'tl_click');
      return { ok: true };
    }, () => undefined);
    // a call that throws still leaves its record
    await assert.rejects(withFinalOutcome(store, async () => { await store.recordStep(step('tl_evaluate', { ok: true })); throw new Error('boom'); }, () => undefined), /boom/);
    assert.deepEqual((await records()).map(([name, ok]) => [name, ok]), [
      ['tl_describe_screen', false], ['tl_navigate', false], ['tl_get_state', true], ['tl_click', true], ['tl_evaluate', true],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a tool name is no part of the path a record is written to', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tl-knowledge-'));
  try {
    const file = await new RedactingKnowledgeStore(dir).recordStep({
      sessionId: 's1',
      context: 'prod',
      tool: { name: 'tl_x/../../../../escaped', input: {} },
      timing: { startedAt: '', completedAt: '', durationMs: 0 },
      outcome: { ok: false },
    });
    assert.equal(dirname(file), join(dir, 's1', 'steps'));
    assert.match(file, /-tl_x_+escaped\.json$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
