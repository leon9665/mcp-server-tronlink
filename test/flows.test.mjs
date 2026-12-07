import { test } from 'node:test';
import assert from 'node:assert/strict';

import { schemas } from '@tronlink/tronlink-mcp-core';
import { builtinFlows } from '../dist/flows/index.js';
import { NUMBER_PARAM, OBJECT_PARAM } from '../dist/flows/params.js';

/** The value an agent would put in for a parameter, following its description. */
function exampleValue(param) {
  if (param.description.includes(NUMBER_PARAM)) return Number(param.example ?? param.default);
  if (param.description.includes(OBJECT_PARAM)) {
    return {
      raw_data: {
        ref_block_bytes: '0001',
        ref_block_hash: '0102030405060708',
        expiration: 1,
        timestamp: 0,
        contract: [{ type: 'TransferContract', parameter: { value: {}, type_url: 'type.googleapis.com/protocol.TransferContract' } }],
      },
      signature: ['ab'],
    };
  }
  return param.example ?? param.default ?? 'x';
}

/** Replace {{name}} placeholders: a whole-value placeholder takes the value's own type. */
function substitute(value, values) {
  if (typeof value === 'string') {
    const whole = /^\{\{(\w+)\}\}$/.exec(value);
    if (whole) {
      assert.ok(whole[1] in values, `placeholder {{${whole[1]}}} has no parameter`);
      return values[whole[1]];
    }
    return value.replace(/\{\{(\w+)\}\}/g, (_, name) => {
      assert.ok(name in values, `placeholder {{${name}}} has no parameter`);
      return String(values[name]);
    });
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, values));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, values)]));
  }
  return value;
}

for (const flow of builtinFlows) {
  test(`flow ${flow.id}: every step is valid input once its parameters are filled in`, () => {
    const values = Object.fromEntries(flow.params.map((param) => [param.name, exampleValue(param)]));
    for (const [i, step] of flow.steps.entries()) {
      const schema = schemas[step.tool];
      if (!schema) continue; // browser tools without a core schema
      // strictly, as the server validates: a field the tool does not declare is refused
      const parsed = (schema.strict ? schema.strict() : schema).safeParse(substitute(step.input, values));
      assert.ok(parsed.success, `step ${i + 1} (${step.tool}): ${parsed.success ? '' : parsed.error.message}`);
    }
  });
}

// ── Browser flows: a click on something that is not there ─────────────

/** Run a flow's evaluate script the way the page does, in a page that has none of the elements it looks for. */
async function runInEmptyPage(script) {
  const document = { querySelectorAll: () => [], querySelector: () => null };
  // A clock that moves on a second at each look: a script that waits for an element gives up soon
  let now = 0;
  const clock = { now: () => (now += 1000) };
  // eslint-disable-next-line no-new-func
  return new Function('document', 'window', 'setTimeout', 'Date', `return eval(${JSON.stringify(script)})`)(document, {}, (fn) => setTimeout(fn), clock);
}

for (const flow of builtinFlows) {
  const clicks = flow.steps.filter((step) => step.tool === 'evaluate' && /\.click\(\)/.test(step.input.script));
  if (clicks.length === 0) continue;
  test(`flow ${flow.id}: a click whose element is missing fails the step, so the flow stops there`, async () => {
    for (const step of clicks) {
      await assert.rejects(async () => runInEmptyPage(step.input.script), /not found|not in the token list|did not appear|no search text/, step.description);
    }
  });
}

// ── Enable test networks: the switch is a toggle ──────────────────────

test('flow enable_test_networks: a switch that is already on is left on, one that is off is turned on and checked', async () => {
  const script = builtinFlows.find((flow) => flow.id === 'enable_test_networks').steps.at(-1).input.script;
  /** The row as TronLink renders it: the label, and antd's switch beside it. */
  const pageWithSwitch = (on) => {
    const sw = {
      className: on ? 'ant-switch ant-switch-checked' : 'ant-switch',
      getAttribute: (name) => (name === 'aria-checked' ? String(on) : null),
      click: () => { on = !on; },
    };
    const label = { textContent: 'Show Test Networks', children: [], parentElement: { querySelector: () => sw } };
    return { document: { querySelectorAll: () => [label] }, isOn: () => on };
  };
  for (const startsOn of [false, true]) {
    const page = pageWithSwitch(startsOn);
    // eslint-disable-next-line no-new-func
    const run = () => new Function('document', `return eval(${JSON.stringify(script)})`)(page.document);
    assert.equal(await run(), startsOn ? 'already on: left as it is' : 'turned on');
    assert.equal(page.isOn(), true);
  }
  // a click TronLink does not act on (its background did not answer): not reported as on
  const stuck = pageWithSwitch(false);
  stuck.document.querySelectorAll()[0].parentElement.querySelector().click = () => {};
  let now = 0;
  const run = () => new Function('document', 'Date', `return eval(${JSON.stringify(script)})`)(stuck.document, { now: () => (now += 1000) });
  await assert.rejects(run(), /The Show Test Networks switch did not turn on/);
  // The switch is waited for by a step of its own, which a cancel stops: the
  // script does not go on looking for one to click (after the client gave up)
  const steps = builtinFlows.find((flow) => flow.id === 'enable_test_networks').steps;
  assert.deepEqual(steps.at(-2).input, { selector: 'text="Show Test Networks"', state: 'visible', timeout: 10000 });
  const late = pageWithSwitch(false);
  const elements = late.document.querySelectorAll();
  let shown = false;
  late.document.querySelectorAll = () => (shown ? elements : []);
  const attempt = new Function('document', `return eval(${JSON.stringify(script)})`)(late.document);
  shown = true; // drawn a moment after the script started
  await assert.rejects(attempt, /switch was not found/);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(late.isOn(), false);
});

test('the transfer flows end with a step that fails unless the wallet shows the transfer as broadcast — saying it may have been sent', async () => {
  for (const id of ['transfer_trx', 'transfer_token']) {
    const last = builtinFlows.find((flow) => flow.id === id).steps.at(-1);
    assert.equal(last.tool, 'evaluate', id);
    assert.notEqual(last.optional, true, id);
    // "Transfer failed" on screen, or a prompt: the step fails, and its error is what the agent reads
    let now = 0;
    const page = (text) => new Function('document', 'setTimeout', 'Date', `return eval(${JSON.stringify(last.input.script)})`)(
      { body: { innerText: text } }, (fn) => setTimeout(fn), { now: () => (now += 5000) });
    await assert.rejects(page('Transfer failed'), /may have been sent.*before sending again/);
    assert.equal(await page('… Transaction has been broadcast …'), 'broadcast');
  }
});

test('flow transfer_token: only the one TRC20 entry of that symbol or name is selected, once the list has loaded', async (t) => {
  const { chromium } = await import('playwright');
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    t.skip('no Playwright Chromium installed');
    return;
  }
  const steps = builtinFlows.find((flow) => flow.id === 'transfer_token').steps;
  // the name is typed into the list's search box; the selecting script reads it from there
  const search = steps.find((s) => s.tool === 'type' && s.input.text === '{{tokenName}}');
  const open = steps[steps.indexOf(search) - 1].input.script;
  const { script } = steps[steps.indexOf(search) + 1].input;
  assert.doesNotMatch(script, /\{\{/);
  // TronLink's generateSelectedText: the part matching the search is wrapped apart
  const marked = (text, key) => {
    const at = text.toUpperCase().indexOf(key.toUpperCase());
    if (!key || at === -1) return `<span>${text}</span>`;
    return `<div class="searchWrap">${text.slice(0, at)}<span class="search">${text.slice(at, at + key.length)}</span>${text.slice(at + key.length)}</div>`;
  };
  /** A contract address of each entry's own (base58: no 0, O, I or l). */
  const addr = (id) => `T${id.replace(/[^1-9A-HJ-NP-Za-km-z]/g, 'x')}${'x'.repeat(33)}`.slice(0, 34);
  /** What selecting the USDT entry `id` reports, and keeps for the check before signing. */
  const chosen = (id) => [`selected USDT (TRC20, ${addr(id)})`, [id, { to: 'TRecipient', token: { symbol: 'USDT', contract: addr(id) } }]];
  /** Nothing selected: the transfer noted so far has no token. */
  const NONE = ['-', { to: 'TRecipient' }];
  // An entry as TronLink's TokenSelect draws it: logo, symbol, "(name)" (in
  // OverflowTooltip's wrapper), type tag, balance, contract address
  // (earlier versions have no wrapper round the title)
  const entry = (id, symbol, name, type, key = 'USDT', wrapped = true, contract = addr(id)) => {
    const title = `<span class="tokenTitle">${marked(symbol, key)}<div class="name"><i>(</i>${marked(name, key)}<i>)</i></div></span>`;
    return `<div class="item" onclick="window.picked = '${id}'"><div><img src="data:," alt=""></div>` +
      `<div><div>${wrapped ? `<span class="wrapper">${title}</span>` : title}${type ? `<div>${type}</div>` : ''}<div class="riskTip"></div></div>` +
      `<p><span class="wrapper"><span><span>10</span></span></span></p><div class="tokenAddress"><span>${contract}</span></div></div></div>`;
  };
  const skeleton = '<div class="item"><div><span class="ant-skeleton"></span></div></div>';
  try {
    const page = await browser.newPage();
    const run = async (entries, { loadingFor = 0, key = 'USDT' } = {}) => {
      await page.setContent(`<div id="tokenSelect"><input placeholder="Name/Token ID/Contract Address"><img src="data:,"><div id="list">${loadingFor ? skeleton : entries.join('')}</div></div>`);
      await page.fill(search.input.selector, key);
      await page.evaluate(() => { window.picked = '-'; window.__tlmcpTransfer = { to: 'TRecipient' }; });
      if (loadingFor) await page.evaluate(([html, ms]) => setTimeout(() => { document.querySelector('#list').innerHTML = html; }, ms), [entries.join(''), loadingFor]);
      const outcome = await page.evaluate(script).then((result) => result, (error) => error.message);
      return [outcome, await page.evaluate(() => [window.picked, window.__tlmcpTransfer])];
    };
    // the symbol and the name may be the same text: still one entry
    assert.deepEqual(await run([entry('usdt', 'USDT', 'USDT', 'TRC20')]), chosen('usdt'));
    // a TRC10 token of the same name is not the one asked for
    assert.deepEqual(await run([entry('trc10', 'USDT', 'Tether', 'TRC10'), entry('usdt', 'USDT', 'Tether USD', 'TRC20')]), chosen('usdt'));
    const [onlyTrc10, none] = await run([entry('trc10', 'USDT', 'Tether', 'TRC10')]);
    assert.match(onlyTrc10, /USDT in the token list is not a TRC20 token \(TRC10, TRC721 or one added by hand\): nothing was selected or sent/);
    assert.deepEqual(none, NONE);
    const [two, neither] = await run([entry('usdt', 'USDT', 'Tether USD', 'TRC20'), entry('fake', 'USDT', 'Fake', 'TRC20')]);
    assert.match(two, /Several TRC20 entries are named USDT: nothing was selected or sent/);
    assert.deepEqual(neither, NONE);
    // USDT.e has "USDT" wrapped apart in its symbol: it is not USDT
    const [onlyE, notE] = await run([entry('usdte', 'USDT.e', 'Tether USD Bridged', 'TRC20')]);
    assert.match(onlyE, /USDT is not in the token list/);
    assert.deepEqual(notE, NONE);
    assert.deepEqual(await run([entry('usdte', 'USDT.e', 'Tether USD Bridged', 'TRC20'), entry('usdt', 'USDT', 'Tether USD', 'TRC20')]), chosen('usdt'));
    // by its whole name, which keeps its symbol for the check before signing
    assert.deepEqual(await run([entry('usdte', 'USDT.e', 'Tether USD Bridged', 'TRC20', 'Tether USD'), entry('usdt', 'USDT', 'Tether USD', 'TRC20', 'Tether USD')], { key: 'Tether USD' }),
      chosen('usdt'));
    // letter case counts
    assert.match((await run([entry('usdt', 'USDT', 'Tether USD', 'TRC20', 'usdt')], { key: 'usdt' }))[0], /usdt is not in the token list/);
    // the type is told by the tag after the title, not by a name that reads "TRC20"
    const [fakeTag, notFake] = await run([entry('trc10', 'USDT', 'TRC20', 'TRC10')]);
    assert.match(fakeTag, /not a TRC20 token/);
    assert.deepEqual(notFake, NONE);
    // earlier TronLink versions: no wrapper round the title
    assert.deepEqual(await run([entry('trc10', 'USDT', 'Tether', 'TRC10', 'USDT', false), entry('usdt', 'USDT', 'Tether USD', 'TRC20', 'USDT', false)]),
      chosen('usdt'));
    // no recipient noted (the page was loaded anew since step 1): nothing is selected
    await page.setContent(`<div id="tokenSelect"><input placeholder="Name/Token ID/Contract Address" value="USDT"><div>${entry('usdt', 'USDT', 'Tether USD', 'TRC20')}</div></div>`);
    await page.evaluate(() => { window.picked = '-'; delete window.__tlmcpTransfer; });
    await assert.rejects(page.evaluate(script), /The recipient was not noted: nothing was selected or sent/);
    assert.equal(await page.evaluate(() => window.picked), '-');
    // the contract is the entry's own (its last line), not a name that reads like an address
    assert.deepEqual(await run([entry('usdt', 'USDT', addr('other'), 'TRC20')]), chosen('usdt'));
    // an entry without its contract address is not selected
    const [noAddress, notSelected] = await run([entry('usdt', 'USDT', 'Tether USD', 'TRC20', 'USDT', true, '')]);
    assert.match(noAddress, /The USDT entry shows no contract address: nothing was selected or sent/);
    assert.deepEqual(notSelected, NONE);
    // a list drawn otherwise than expected fails, rather than leaving the step waiting
    await page.setContent('<div id="tokenSelect"><input placeholder="Name/Token ID/Contract Address" value="USDT"></div>');
    const broken = await page.evaluate(`(() => { Object.defineProperty(document.querySelector('#tokenSelect'), 'querySelectorAll', { value: () => { throw new Error('boom'); } }); return ${JSON.stringify(script)}; })()`)
      .then((code) => page.evaluate(code)).then(() => 'resolved', (error) => error.message);
    assert.match(broken, /The token list could not be read \(boom\): nothing was selected or sent/);
    // a list still loading (skeleton) is waited for
    assert.deepEqual(await run([entry('usdt', 'USDT', 'Tether USD', 'TRC20')], { loadingFor: 900 }), chosen('usdt'));

    // The selector on the amount page, as TokenInput draws it, opens the list
    // whichever token it shows (TronLink brings back the one of a transfer left at the confirm page)
    // (earlier versions: no wrapper round the name)
    for (const [symbol, name, wrapped] of [['TRX', 'TRX', true], ['USDT', 'Tether USD', true], ['USDT', 'Tether USD', false]]) {
      const tokenName = `<p class="tokenName"><span class="abbr">${symbol}</span><span class="completeName">(${name})</span></p>`;
      await page.setContent('<p class="balance"><span>Balance</span><span>(10)</span></p>' +
        '<div class="tokenInput"><p class="title">Token</p><div class="inputBox" onclick="window.opened = true"><div><div><img src="data:,"></div>' +
        `${wrapped ? `<span class="wrapper">${tokenName}</span>` : tokenName}<div class="selectIcon"></div></div></div></div>`);
      await page.evaluate(() => { window.__tlmcpTransfer = { to: 'TRecipient', token: 'stale' }; window.opened = false; });
      assert.equal(await page.evaluate(open), 'opened the token list', symbol);
      assert.equal(await page.evaluate(() => window.opened), true, symbol);
      // what an earlier run selected is not taken for this one
      assert.deepEqual(await page.evaluate(() => window.__tlmcpTransfer), { to: 'TRecipient' }, symbol);
    }
    // A client that cancelled while the script waited (the server names each script, and lists in the
    // page those cancelled): what shows later is not clicked — by that script; another goes on
    const drawnLater = '<div class="tokenInput"><div class="inputBox" onclick="window.opened = true"><div><div><img src="data:,"></div>' +
      '<p class="tokenName"><span class="abbr">TRX</span><span class="completeName">(TRX)</span></p></div></div></div>';
    const named = (call) => open.replaceAll('__TLMCP_CALL__', call);
    const runScript = (script) => page.evaluate(script).then((result) => result, (error) => error.message);
    for (const [cancelled, beside] of [[true, false], [false, false], [true, true]]) {
      await page.setContent('<div id="root"></div>');
      await page.evaluate(() => { window.opened = false; window.__tlmcpCancelled = []; });
      const waiting = runScript(named('mine'));
      const other = beside ? runScript(named('other')) : undefined;
      await page.waitForTimeout(300);
      if (cancelled) await page.evaluate(() => { window.__tlmcpCancelled.push('mine'); });
      await page.evaluate((html) => { document.querySelector('#root').innerHTML = html; }, drawnLater);
      assert.match(await waiting, cancelled ? /Cancelled by the client: nothing was selected or sent/ : /opened the token list/);
      if (other) assert.match(await other, /opened the token list/);
      assert.equal(await page.evaluate(() => window.opened === true), !cancelled || beside);
    }
  } finally {
    await browser.close();
  }
});

/** A TronLink button that takes clicks, in a release build (hashed class) or a development one. */
const BUTTON = 'button.is-valid:is(.B1a7cASr1kJ_GaXOoFFL, [class*="Button-m__customButton"])';

test('the transfer flows click "Send" and "Sign" only once TronLink has made them valid', () => {
  // TronLink's buttons ignore clicks while not .is-valid (no disabled attribute): an element.click() would pass unnoticed
  for (const id of ['transfer_trx', 'transfer_token']) {
    const steps = builtinFlows.find((flow) => flow.id === id).steps;
    assert.equal(steps.filter((step) => step.tool === 'evaluate' && /\.click\(\)/.test(step.input.script) && /'(Send|Sign)'/.test(step.input.script)).length, 0, id);
    const clicks = steps.filter((step) => step.tool === 'click').map((step) => step.input.selector);
    assert.ok(clicks.length === 3 && clicks.every((selector) => /\.is-valid\b/.test(selector)), `${id}: ${clicks}`);
    const sign = steps.findIndex((step) => step.tool === 'click' && /Sign/.test(step.input.selector));
    // the confirm page is waited for first: a click started on the amount page would find nothing there
    const wait = steps.slice(0, sign).findLast((step) => step.tool === 'wait_for');
    assert.equal(wait.input.selector, `${BUTTON}:has-text("Sign")`, id);
    // "Sign" is clicked only as the button the check has passed: with the check
    // failed or skipped (a batch going on after errors), there is none to click
    assert.equal(steps[sign].input.selector, `${BUTTON}[data-tlmcp-checked]:has-text("Sign")`, id);
    assert.deepEqual(steps.slice(steps.indexOf(wait) + 1, sign).map((step) => step.tool), ['evaluate'], id);
    assert.match(steps[sign - 1].input.script, /setAttribute\('data-tlmcp-checked'/, id);
  }
});

test('the transfer flows click "Next" only once TronLink has enabled it (no forced click)', () => {
  for (const id of ['transfer_trx', 'transfer_token']) {
    const next = builtinFlows.find((flow) => flow.id === id).steps.find((step) => step.tool === 'click' && /Next/.test(step.description));
    assert.ok(next, id);
    assert.notEqual(next.input.force, true, id);
    // TronLink does not disable it while the address is checked: it drops is-valid and ignores the click
    assert.equal(next.input.selector, BUTTON, id);
    // the next step waits for the amount screen before touching it
    const after = builtinFlows.find((flow) => flow.id === id).steps.at(builtinFlows.find((flow) => flow.id === id).steps.indexOf(next) + 1);
    assert.equal(after.tool, 'wait_for', id);
  }
});

test('the transfer flows sign only what was entered: the confirm page must show its amount, its recipient and its asset', async (t) => {
  const { chromium } = await import('playwright');
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    t.skip('no Playwright Chromium installed');
    return;
  }
  const TO = 'TKvSbBGaHUy8npTTSr2R9GQLLXEeGZ5y54';
  const OTHER = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';
  const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
  const USDTE = 'TXLAQ63Xg1NAzckPwKHvzw7CSEmLMEqcdj';
  // TronLink's confirm page: TokenDetail ("<amount> <symbol>"), AddressDetail
  // (From, To, then a token's "Contract Called" or "Token ID")
  const confirmPage = ({ shown, to = TO, contract, tokenId, signReady = true, staleMark = false, devBuild = false }) => `<div id="tokenDetail"><div><img src="data:,"></div><h1>Transfer</h1><p class="amount"><span>${shown}</span></p></div>` +
    `<div class="addressDetail"><div class="accountInfo"><div><h3>From</h3><p class="address">${OTHER}</p><p class="name">Main</p></div>` +
    `<div class="toAddress"><div class="labels"></div><h3>To</h3><p class="address">${to}</p><p class="name"></p></div></div>` +
    (tokenId ? `<div class="contractInfo"><p class="title">Token ID</p><div><p class="contractAddress">${tokenId}</p></div></div>` : '') +
    (contract ? `<div class="contractInfo"><p class="title">Contract Called</p><div><div class="contractAddress"><img src="data:,"><div class="text">${contract}</div></div><p class="contractName">USDT</p></div></div>` : '') +
    `</div><button class="${devBuild ? DEV_CLASS : 'B1a7cASr1kJ_GaXOoFFL'} is-valid">Reject</button>` +
    `<button id="sign" class="${devBuild ? DEV_CLASS : 'B1a7cASr1kJ_GaXOoFFL'} ${signReady ? 'is-valid' : 'is-invalid'}"${staleMark ? ' data-tlmcp-checked' : ''}>Sign</button>`;
  // as a development build of TronLink names the button's class
  const DEV_CLASS = 'src-components-Button-Button-m__customButton';
  try {
    const page = await browser.newPage();
    const checkOf = (id) => {
      const steps = builtinFlows.find((flow) => flow.id === id).steps;
      const sign = steps.findIndex((step) => step.tool === 'click' && /Sign/.test(step.input.selector));
      assert.equal(steps[sign - 1].tool, 'evaluate', id);
      return steps[sign - 1].input.script;
    };
    const confirm = async (id, entered, shown) => {
      await page.setContent(confirmPage(shown));
      await page.evaluate((transfer) => { window.__tlmcpTransfer = transfer; }, entered);
      const outcome = await page.evaluate(checkOf(id)).then((result) => result, (error) => error.message);
      // "Sign" can be clicked (by the flow's own click step) only if the check passed it
      const clickable = await page.locator(signOf(id)).count();
      assert.equal(clickable, /^shows the transfer entered/.test(outcome) ? 1 : 0, `${id}: ${outcome}`);
      return outcome;
    };
    const signOf = (id) => builtinFlows.find((flow) => flow.id === id).steps.find((step) => step.tool === 'click' && /Sign/.test(step.input.selector)).input.selector;

    // TRX
    const trx = { to: TO, amount: '2' };
    assert.equal(await confirm('transfer_trx', trx, { shown: '2 TRX' }), `shows the transfer entered: 2 TRX to ${TO}`);
    // the amount shown is not the one entered
    assert.match(await confirm('transfer_trx', trx, { shown: '7 TRX' }), /shows "7 TRX", not the transfer entered: the amount entered is 2\. Nothing was signed/);
    assert.match(await confirm('transfer_trx', trx, { shown: '20 TRX' }), /the amount entered is 2\./);
    assert.match(await confirm('transfer_trx', trx, { shown: '2.000001 TRX' }), /the amount entered is 2\./);
    // as TronLink writes amounts: thousands separated, zeros at the end dropped
    assert.match(await confirm('transfer_trx', { to: TO, amount: '1234567.50' }, { shown: '1,234,567.5 TRX' }), /^shows the transfer entered/);
    assert.match(await confirm('transfer_trx', { to: TO, amount: '0.50' }, { shown: '0.5 TRX' }), /^shows the transfer entered/);
    assert.match(await confirm('transfer_trx', { to: TO, amount: '1234567.5' }, { shown: '1,234,567.51 TRX' }), /the amount entered is 1234567\.5\./);
    // another recipient
    assert.match(await confirm('transfer_trx', trx, { shown: '2 TRX', to: OTHER }), new RegExp(`the recipient entered is ${TO}, the one shown ${OTHER}\\. Nothing was signed`));
    // the token of a transfer left at the confirm page, brought back by step 2 — also one whose symbol is TRX
    assert.match(await confirm('transfer_trx', trx, { shown: '2 USDT', contract: USDT }), /it is not a TRX transfer \(it shows a Contract Called: a token\)/);
    assert.match(await confirm('transfer_trx', trx, { shown: '2 TRX', contract: USDT }), /it is not a TRX transfer \(it shows a Contract Called: a token\)/);
    assert.match(await confirm('transfer_trx', trx, { shown: '2 TRX', tokenId: '1002000' }), /it shows a Token ID: a token/);
    // a development build of TronLink: the same button, under its other class name
    assert.match(await confirm('transfer_trx', trx, { shown: '2 TRX', devBuild: true }), /^shows the transfer entered/);
    assert.match(await confirm('transfer_trx', trx, { shown: '7 TRX', devBuild: true }), /the amount entered is 2\./);
    // a mark left by an earlier check does not pass a transfer that fails this one
    assert.match(await confirm('transfer_trx', trx, { shown: '7 TRX', staleMark: true }), /the amount entered is 2\./);
    // "Sign" not valid (yet): not marked, nothing to click
    assert.match(await confirm('transfer_trx', trx, { shown: '2 TRX', signReady: false }), /"Sign" is not ready: nothing was signed/);
    // nothing noted in this page (reloaded meanwhile), or a page that shows nothing
    assert.match(await confirm('transfer_trx', undefined, { shown: '2 TRX' }), /the amount entered is not known; the recipient entered is not known/);
    assert.match(await confirm('transfer_trx', trx, { shown: '' }), /Nothing was signed/);

    // A token
    const usdt = { to: TO, amount: '10', token: { symbol: 'USDT', contract: USDT } };
    assert.equal(await confirm('transfer_token', usdt, { shown: '10 USDT', contract: USDT }), `shows the transfer entered: 10 USDT to ${TO}`);
    assert.match(await confirm('transfer_token', usdt, { shown: '70 USDT', contract: USDT }), /the amount entered is 10\./);
    assert.match(await confirm('transfer_token', usdt, { shown: '10 USDT', contract: USDT, to: OTHER }), /the recipient entered is/);
    assert.match(await confirm('transfer_token', usdt, { shown: '10 USDT.e', contract: USDT }), /the token selected is USDT \(TR7N/);
    // another token of the same symbol
    assert.match(await confirm('transfer_token', usdt, { shown: '10 USDT', contract: USDTE }), new RegExp(`the token selected is USDT \\(${USDT}\\), the contract shown ${USDTE}`));
    assert.match(await confirm('transfer_token', usdt, { shown: '10 USDT' }), /the contract shown none/);
    assert.match(await confirm('transfer_token', usdt, { shown: '10 USDT', tokenId: '1002000' }), /the contract shown none/);
    assert.match(await confirm('transfer_token', { to: TO, amount: '10' }, { shown: '10 USDT', contract: USDT }), /the token selected is none/);

    // What is checked against is what was asked for: what tl_type noted on each
    // field as it typed (__tlmcpTyped) — not what the field holds by then
    for (const id of ['transfer_trx', 'transfer_token']) {
      const steps = builtinFlows.find((flow) => flow.id === id).steps;
      const [typeTo, noteTo] = steps.slice(steps.findIndex((step) => step.tool === 'type' && step.input.text === '{{recipientAddress}}'));
      const [typeAmount, noteAmount] = steps.slice(steps.findIndex((step) => step.tool === 'type' && step.input.text === '{{amount}}'));
      assert.deepEqual([noteTo.tool, noteAmount.tool], ['evaluate', 'evaluate'], id);
      await page.setContent('<textarea placeholder="Paste or enter the account address"></textarea><input placeholder="0">');
      const typed = (selector, text, shownAs = text) => page.evaluate(([sel, t, v]) => { const el = document.querySelector(sel); el.value = v; el.__tlmcpTyped = t; }, [selector, text, shownAs]);
      const record = () => page.evaluate(() => window.__tlmcpTransfer ?? null);
      const noted = (selector) => page.evaluate((sel) => document.querySelector(sel).__tlmcpTyped ?? null, selector);
      // The transfer before left its record. With no recipient noted for this
      // one, that record is dropped all the same: nothing of it is left to be signed
      await page.evaluate(() => { window.__tlmcpTransfer = { to: 'TEarlierRecipient', amount: '99', token: 'earlier' }; });
      // (a field filled by something else than tl_type holds nothing that was asked for)
      await page.fill(typeTo.input.selector, TO);
      await assert.rejects(page.evaluate(noteTo.input.script), /No recipient was typed into the form/, id);
      assert.equal(await record(), null, id);
      await typed(typeTo.input.selector, ` ${TO} `);
      await page.evaluate(noteTo.input.script);
      assert.deepEqual(await record(), { to: TO }, id);
      // the note is taken off the field as it is read: it does not stay in the page
      assert.equal(await noted(typeTo.input.selector), null, id);
      // no amount noted: the transfer's record is dropped, not left half filled
      await page.fill(typeAmount.input.selector, '7');
      await assert.rejects(page.evaluate(noteAmount.input.script), /No amount was typed into the form/, id);
      assert.equal(await record(), null, id);
      await typed(typeTo.input.selector, TO);
      await page.evaluate(noteTo.input.script);
      // 2 was typed; the page has since made the field 7: 2 is what was asked for
      await typed(typeAmount.input.selector, '2', '7');
      await page.evaluate(noteAmount.input.script);
      assert.deepEqual(await record(), { to: TO, amount: '2' }, id);
      assert.equal(await noted(typeAmount.input.selector), null, id);
      // no recipient noted (the page was loaded anew since)
      await typed(typeAmount.input.selector, '2');
      await page.evaluate(() => { delete window.__tlmcpTransfer; });
      await assert.rejects(page.evaluate(noteAmount.input.script), /the recipient was not noted/, id);
      assert.equal(await noted(typeAmount.input.selector), null, id);
    }
  } finally {
    await browser.close();
  }
});

test('flow switch_network: the name is not run as code, and the switch is checked', async (t) => {
  const steps = builtinFlows.find((flow) => flow.id === 'switch_network').steps;
  assert.ok(steps.filter((step) => step.tool === 'evaluate').every((step) => !/\{\{/.test(step.input.script)));
  const home = steps.find((step) => step.tool === 'evaluate' && /#\/home/.test(step.input.script));
  let now = 0;
  const after = (hash) => new Function('location', 'setTimeout', 'Date', `return eval(${JSON.stringify(home.input.script)})`)(
    { hash }, (fn) => setTimeout(fn), { now: () => (now += 5000) });
  assert.equal(await after('#/home'), 'switched');
  // the switch failed (still on the list), or the wallet locked
  await assert.rejects(after('#/switch_network'), /did not switch the network: it shows #\/switch_network/);
  await assert.rejects(after('#/login'), /did not switch the network: it shows #\/login/);

  // Back on the home page — also where the list's back arrow leads, with no
  // switch — the list is opened again, and the network in use must be the one asked for
  const rest = steps.slice(steps.indexOf(home) + 1);
  // (the selector is waited for by a step of its own, which a cancel stops: the script clicks at once or not at all)
  assert.deepEqual(rest.map((step) => step.tool), ['wait_for', 'evaluate', 'evaluate', 'wait_for', 'navigate']);
  const [awaited, opener] = rest.splice(0, 2);
  rest.unshift(opener);
  assert.equal(awaited.input.state, 'attached');
  assert.match(awaited.input.selector, /sRlc9DB6WxWEc__c2Yag/);
  assert.match(rest[0].input.script, /sRlc9DB6WxWEc__c2Yag/);
  assert.doesNotMatch(rest[0].input.script, /setTimeout/);
  const { chromium } = await import('playwright');
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    t.skip('no Playwright Chromium installed');
    return;
  }
  try {
    const page = await browser.newPage();
    // TronLink's SwitchNetworkPage: a networkItem per network, netActive on the one in use
    const list = (inUse) => ['TRON Mainnet (TronGrid)', 'TRON Nile Testnet'].map((name) =>
      `<div class="nhOgUeSR30PLPSHcRrIJ${name === inUse ? ' awqP0xNoncPEIDytXxZP' : ''}"><div class="chainIcon"></div>` +
      `<div class="m0YGoiq475MSbiHwbJgO">TRON ${name.slice(5)}</div><i></i></div>`).join('');
    const check = substitute(rest[2].input, { networkName: 'TRON Nile Testnet' });
    await page.setContent(list('TRON Nile Testnet'));
    assert.equal(await page.evaluate(rest[1].input.script), 'TronLink is on TRON Nile Testnet');
    await page.waitForSelector(check.selector, { state: check.state, timeout: check.timeout });
    // a development build of TronLink names the same elements otherwise
    await page.setContent('<div class="src-popup-pages-SwitchNetworkPage-SwitchNetworkPage-m__networkItem"><div>TRON Mainnet (TronGrid)</div></div>' +
      '<div class="src-popup-pages-SwitchNetworkPage-SwitchNetworkPage-m__networkItem src-popup-pages-SwitchNetworkPage-SwitchNetworkPage-m__netActive"><div>TRON Nile Testnet</div></div>');
    assert.equal(await page.evaluate(rest[1].input.script), 'TronLink is on TRON Nile Testnet');
    await page.waitForSelector(check.selector, { state: check.state, timeout: check.timeout });
    assert.match(rest[0].input.script, /NetworkBadge-m__networkBadge/);
    // the selector: clicked when it is there, in either build; not waited for when it is not
    for (const badge of ['sRlc9DB6WxWEc__c2Yag', 'src-popup-components-NetworkBadge-NetworkBadge-m__networkBadge']) {
      await page.setContent(`<div class="${badge}" onclick="window.opened = true"></div>`);
      await page.waitForSelector(awaited.input.selector, { state: awaited.input.state, timeout: 2000 });
      assert.equal(await page.evaluate(rest[0].input.script), 'clicked network selector');
      assert.equal(await page.evaluate(() => window.opened), true);
    }
    await page.setContent('<div id="root"></div>');
    await assert.rejects(page.evaluate(rest[0].input.script), /network selector not found/);
    // …and the "Networks" option of the settings page alike
    const [awaitedOption, option] = builtinFlows.find((flow) => flow.id === 'enable_test_networks').steps.slice(1, 3);
    assert.deepEqual([awaitedOption.tool, awaitedOption.input.state, option.tool], ['wait_for', 'attached', 'evaluate']);
    assert.doesNotMatch(option.input.script, /setTimeout/);
    await page.setContent('<div><p>Networks and more</p><div onclick="window.opened = true"><span>Networks</span></div></div>');
    await page.waitForSelector(awaitedOption.input.selector, { state: awaitedOption.input.state, timeout: 2000 });
    assert.equal(await page.evaluate(option.input.script), 'clicked');
    assert.equal(await page.evaluate(() => window.opened), true);
    await page.setContent('<div id="root"></div>');
    await assert.rejects(page.evaluate(option.input.script), /Networks option not found/);
    // still on mainnet: the step fails
    await page.setContent(list('TRON Mainnet (TronGrid)'));
    assert.equal(await page.evaluate(rest[1].input.script), 'TronLink is on TRON Mainnet (TronGrid)');
    await assert.rejects(page.waitForSelector(check.selector, { state: check.state, timeout: check.timeout }), /Timeout/);
    // a list that marks none as in use
    await page.setContent(list(''));
    const noneMarked = await page.evaluate(`(() => { let t = Date.now(); Date.now = () => (t += 5000); return ${rest[1].input.script}; })()`)
      .then(() => 'resolved', (error) => error.message);
    assert.match(noneMarked, /did not show which network TronLink is on/);
  } finally {
    await browser.close();
  }
});

test('flow params are not pasted into scripts (a name with a quote would break it, or run as code)', () => {
  for (const flow of builtinFlows) {
    for (const step of flow.steps.filter((s) => s.tool === 'evaluate')) assert.doesNotMatch(step.input.script, /\{\{/, `${flow.id}: ${step.description}`);
  }
});
