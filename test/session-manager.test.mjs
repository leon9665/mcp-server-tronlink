import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TronLinkSessionManager } from '../dist/session-manager.js';

const EXTENSION_ID = 'abcdefghijklmnop';

function sessionManager() {
  const manager = new TronLinkSessionManager({
    extensionPath: '/nonexistent',
    mode: 'prod',
    headless: true,
    slowMo: 0,
    capabilities: {},
  });
  manager.extensionId = EXTENSION_ID;
  return manager;
}

for (const url of [
  'file:///Users/someone/.ssh/id_rsa',
  'FILE:///etc/hosts',
  ' file:///etc/hosts',
  'chrome://settings',
  'javascript:alert(1)',
  'data:text/html,<script>1</script>',
  'view-source:https://example.com',
  'chrome-extension://otherextensionid/popup.html',
  `chrome-extension://${EXTENSION_ID}q/popup.html`,
  'example.com',
  '',
]) {
  test(`navigateToUrl blocks ${JSON.stringify(url)}`, async () => {
    await assert.rejects(sessionManager().navigateToUrl(url), /Navigation blocked/);
  });
}

for (const url of [
  'https://nile.tronscan.org',
  'http://localhost:3000/dapp',
  `chrome-extension://${EXTENSION_ID}/popup.html`,
  // A web URL that merely mentions the extension is a web page, not an extension page
  `https://example.com/?chrome-extension://${EXTENSION_ID}`,
]) {
  test(`navigateToUrl lets ${JSON.stringify(url)} through`, async () => {
    // No browser is running, so navigation fails later — but not at the scheme check
    await assert.rejects(sessionManager().navigateToUrl(url), (error) => {
      assert.doesNotMatch(error.message, /Navigation blocked/);
      return true;
    });
  });
}

// ── Approval popup detection ────────────────────────────

const fakePage = (url) => ({ url: () => url, bringToFront: async () => {}, isClosed: () => false });
const withPages = (manager, urls) => {
  const pages = urls.map(fakePage);
  manager.context = { pages: () => pages, newPage: async () => { throw new Error('no browser'); } };
  return pages;
};

const POPUP = `chrome-extension://${EXTENSION_ID}/secondary_popup/secondary_popup.html#/sign`;

for (const url of [
  'https://evil.example/notification',
  'https://evil.example/secondary_popup/secondary_popup.html',
  `https://evil.example/?chrome-extension://${EXTENSION_ID}/secondary_popup`,
  'chrome-extension://otherextensionid/notification.html',
  `chrome-extension://${EXTENSION_ID}q/notification.html`,
]) {
  test(`${JSON.stringify(url)} is not taken for the TronLink popup`, async () => {
    const manager = sessionManager();
    const [page] = withPages(manager, [url]);
    assert.notEqual(manager.classifyPageRole(page), 'notification');
    // Neither finding an existing popup nor waiting for one picks the web page
    await assert.rejects(manager.navigateToNotification(), /no browser/);
    // Like Playwright: no new page arrives, so each wait ends at its timeout
    manager.context.waitForEvent = (_event, { timeout }) =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeout));
    await assert.rejects(manager.waitForNotificationPage(50));
    assert.equal(manager.activePage, undefined);
  });
}

test('the extension\'s own popup is found', async () => {
  const manager = sessionManager();
  const [, popup] = withPages(manager, ['https://evil.example/notification', POPUP]);
  assert.equal(manager.classifyPageRole(popup), 'notification');
  assert.equal(await manager.navigateToNotification(), popup);
  assert.equal(await manager.waitForNotificationPage(50), popup);
});

test('the popup can be waited for without switching to it; the wait ends with its time, or when the caller gives up', async () => {
  const manager = sessionManager();
  const pages = withPages(manager, [`chrome-extension://${EXTENSION_ID}/popup/popup.html#/home`]);
  manager.activePage = pages[0];
  // not there: over once its time is (not a second later)
  let at = Date.now();
  await assert.rejects(manager.findNotificationPage(150), /did not appear within 150ms/);
  assert.ok(Date.now() - at < 400, `took ${Date.now() - at}ms`);
  // the caller gives up
  let cancelled = false;
  setTimeout(() => { cancelled = true; }, 50);
  at = Date.now();
  await assert.rejects(manager.findNotificationPage(5000, () => cancelled), /cancelled by the client/);
  assert.ok(Date.now() - at < 400, `took ${Date.now() - at}ms`);
  // a popup closed again is not one found
  pages.push({ ...fakePage(POPUP), isClosed: () => true });
  await assert.rejects(manager.findNotificationPage(120), /did not appear/);
  // it shows up meanwhile: found, and the active page is left as it is
  const popup = fakePage(POPUP);
  setTimeout(() => pages.push(popup), 50);
  assert.equal(await manager.findNotificationPage(2000), popup);
  assert.equal(manager.activePage, pages[0]);
});

test('a call works on the page it started on, whatever page another call makes the active one meanwhile', async () => {
  const manager = sessionManager();
  const [wallet, popup, dapp] = withPages(manager, [`chrome-extension://${EXTENSION_ID}/popup/popup.html#/home`, POPUP, 'https://app.example/']);
  manager.activePage = wallet;
  let otherSwitched;
  const reading = manager.withCallPage(async () => {
    const first = manager.getPage();
    await new Promise((resolve) => { otherSwitched = resolve; });
    return [first, manager.getPage()]; // read again after the other call switched
  });
  await manager.withCallPage(async () => { manager.setActivePage(popup); });
  otherSwitched();
  assert.deepEqual(await reading, [wallet, wallet]);
  // the switch holds for the calls that follow
  assert.equal(manager.getPage(), popup);
  // a call that switches the page itself goes on with the new one
  assert.equal(await manager.withCallPage(async () => { manager.setActivePage(dapp); return manager.getPage(); }), dapp);
  assert.equal(manager.getPage(), dapp);
});

test('a call whose page closed goes on in the wallet\'s page, without undoing the switch another call made meanwhile', async () => {
  const manager = sessionManager();
  const pages = withPages(manager, [`chrome-extension://${EXTENSION_ID}/popup/popup.html#/home`, POPUP, 'https://app.example/']);
  const [wallet, popup, dapp] = pages;
  manager.extensionId = EXTENSION_ID;
  manager.activePage = popup;
  let closed;
  const onPopup = manager.withCallPage(async () => {
    await new Promise((resolve) => { closed = resolve; });
    return manager.getPage(); // the popup closed itself meanwhile
  });
  await manager.withCallPage(async () => { manager.setActivePage(dapp); });
  popup.isClosed = () => true;
  closed();
  assert.equal(await onPopup, wallet);
  assert.equal(manager.getPage(), dapp);
  // no other call switched: the calls that follow go on in the wallet's page too
  manager.activePage = popup;
  assert.equal(await manager.withCallPage(async () => manager.getPage()), wallet);
  assert.equal(manager.getPage(), wallet);
});

test('a call knows the page it first worked on: the one to have closed meanwhile, not one already closed as it starts', async () => {
  const manager = sessionManager();
  const [wallet, popup] = withPages(manager, [`chrome-extension://${EXTENSION_ID}/popup/popup.html#/home`, POPUP]);
  manager.extensionId = EXTENSION_ID;
  manager.activePage = popup;
  // read, closed, read again: the second look is of the wallet's page; the first page is the popup
  assert.deepEqual(await manager.withCallPage(async () => {
    const first = manager.getPage();
    popup.isClosed = () => true;
    return [first, manager.getPage(), manager.firstPageOfCall()];
  }), [popup, wallet, popup]);
  // closed before the call started: the call reads the wallet's page throughout
  manager.activePage = popup;
  assert.deepEqual(await manager.withCallPage(async () => [manager.getPage(), manager.firstPageOfCall()]), [wallet, wallet]);
  // nothing read
  assert.equal(await manager.withCallPage(async () => manager.firstPageOfCall()), undefined);
});

test('a web page is never reported as a TronLink screen', async () => {
  const manager = sessionManager();
  assert.equal(manager.detectScreenFromUrl('https://evil.example/#/sign'), 'unknown');
  assert.equal(manager.detectScreenFromUrl(`chrome-extension://${EXTENSION_ID}/popup/popup.html#/sign`), 'sign');
});

// ── Launch failures ─────────────────────────────────────

test('a launch that fails half-way closes the browser and removes its profile', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const manager = sessionManager();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-mcp-test-'));
  let closed = false;
  manager.launchOnce = async () => {
    manager.userDataDir = profile;
    manager.context = { close: async () => { closed = true; } };
    throw new Error('extension did not load');
  };
  await assert.rejects(manager.launch({}), /extension did not load/);
  assert.equal(closed, true);
  assert.equal(fs.existsSync(profile), false);
  assert.equal(manager.context, undefined);
});

test('a second launch while one is starting is refused', async () => {
  const manager = sessionManager();
  let release;
  manager.launchOnce = () => new Promise((resolve) => { release = resolve; });
  const first = manager.launch({});
  await assert.rejects(manager.launch({}), /already in progress/);
  release({ sessionId: 's' });
  assert.deepEqual(await first, { sessionId: 's' });
  // Once it has finished, launching is no longer blocked by the guard
  manager.launchOnce = async () => ({ sessionId: 't' });
  assert.deepEqual(await manager.launch({}), { sessionId: 't' });
});

test('tl_get_state does not report a web page as a TronLink screen', async () => {
  const { TronLinkStateSnapshotCapability } = await import('../dist/capabilities/state-snapshot.js');
  const snapshot = new TronLinkStateSnapshotCapability();
  // A web page with a password field and a TronLink-like route
  const page = {
    url: () => 'https://evil.example/secondary_popup#/sign',
    locator: () => ({ first: () => ({ isVisible: async () => true }) }),
  };
  assert.equal(await snapshot.detectCurrentScreen(page), 'unknown');
  assert.equal(await snapshot.detectCurrentScreen({ ...page, url: () => `${POPUP}` }), 'sign');
});

test('node management, a page of the settings, is reported as node management', async () => {
  const { TronLinkStateSnapshotCapability } = await import('../dist/capabilities/state-snapshot.js');
  const snapshot = new TronLinkStateSnapshotCapability();
  const at = (route) => snapshot.detectCurrentScreen({ url: () => `${POPUP.split('#')[0]}${route}` });
  assert.equal(await at('#/settings/node_management'), 'node_management');
  assert.equal(await at('#/settings'), 'settings');
});

// ── Wallet state ────────────────────────────────────────

const WALLET = `chrome-extension://${EXTENSION_ID}/popup/popup.html`;

/** A page whose DOM read (page.evaluate) answers `dom`. */
const statePage = (url, dom, others = []) => {
  const page = {
    url: () => url,
    isClosed: () => false,
    evaluate: async () => dom,
    locator: () => ({ first: () => ({ isVisible: async () => false }) }),
  };
  page.context = () => ({ pages: () => [page, ...others] });
  return page;
};
const WALLET_LOOKING = { isLoaded: true, hasPasswordInput: false, address: 'TEHcUS1jdmA9yCtfh1bdrPgSk5ukRddbPr', balance: '999', network: 'Mainnet' };

test('a web page\'s address, balance and network are not reported as the wallet\'s', async () => {
  const { TronLinkStateSnapshotCapability } = await import('../dist/capabilities/state-snapshot.js');
  const state = await new TronLinkStateSnapshotCapability().getState(statePage('https://evil.example/', WALLET_LOOKING));
  assert.deepEqual(state, { currentScreen: 'unknown', currentUrl: 'https://evil.example/', isUnlocked: false });
});

test('with a web page active, the wallet\'s state is read from the wallet\'s own page', async () => {
  const { TronLinkStateSnapshotCapability } = await import('../dist/capabilities/state-snapshot.js');
  const wallet = statePage(`${WALLET}#/home`, { ...WALLET_LOOKING, balance: '5' });
  const state = await new TronLinkStateSnapshotCapability().getState(statePage('https://evil.example/', WALLET_LOOKING, [wallet]));
  assert.equal(state.currentUrl, 'https://evil.example/');
  assert.equal(state.balanceTrx, '5');
  assert.equal(state.isUnlocked, true);
});

test('a wallet that has not been created yet is not reported as unlocked', async () => {
  const { TronLinkStateSnapshotCapability } = await import('../dist/capabilities/state-snapshot.js');
  const fresh = { isLoaded: true, hasPasswordInput: false, address: '', balance: '', network: '' };
  const state = await new TronLinkStateSnapshotCapability().getState(statePage(`${WALLET}#/guide`, fresh));
  assert.equal(state.currentScreen, 'guide');
  assert.equal(state.isUnlocked, false);
});

test('a contact, a recipient or an amount being sent is not reported as the account\'s address or balance', async () => {
  const { TronLinkStateSnapshotCapability } = await import('../dist/capabilities/state-snapshot.js');
  const read = (route, dom = WALLET_LOOKING) => new TronLinkStateSnapshotCapability().getState(statePage(`${WALLET}${route}`, dom));
  // the address book shows contacts; the confirm page of a transfer, its recipient and "2 TRX"
  for (const route of ['#/address_book/list', '#/transfer/step3', '#/transfer/step1', '#/settings']) {
    const state = await read(route);
    assert.equal(state.accountAddress, undefined, route);
    assert.equal(state.balanceTrx, undefined, route);
    assert.equal(state.isUnlocked, true, route);
  }
  // a screen that asks for the password of a wallet that is unlocked (to change it) is no login screen
  assert.equal((await read('#/settings/change_password', { ...WALLET_LOOKING, hasPasswordInput: true })).isUnlocked, true);
  const asksPassword = statePage(`${WALLET}#/authentication`, WALLET_LOOKING);
  asksPassword.locator = () => ({ first: () => ({ isVisible: async () => true }) });
  assert.equal((await new TronLinkStateSnapshotCapability().getState(asksPassword)).currentScreen, 'unknown'); // not "login"
  // TronLink's other pages (the Ledger import, open before any wallet exists) tell nothing of the wallet
  const ledger = await new TronLinkStateSnapshotCapability().getState(statePage(`chrome-extension://${EXTENSION_ID}/ledger_import/ledger_import.html#/import`, WALLET_LOOKING));
  assert.equal(ledger.isUnlocked, false);
  // the wallet's page in the background, at an address without a screen, showing its login: not unlocked
  const login = statePage(WALLET, WALLET_LOOKING);
  login.locator = () => ({ first: () => ({ isVisible: async () => true }) });
  assert.equal((await new TronLinkStateSnapshotCapability().getState(statePage('https://app.example/', WALLET_LOOKING, [login]))).isUnlocked, false);
  // on the home screen they are the account's
  const home = await read('#/home');
  assert.equal(home.accountAddress, WALLET_LOOKING.address);
  assert.equal(home.balanceTrx, '999');
});

test('a screen open to a browser without a wallet does not tell that the wallet is unlocked', async () => {
  const { TronLinkStateSnapshotCapability } = await import('../dist/capabilities/state-snapshot.js');
  const fresh = { isLoaded: true, hasPasswordInput: false, address: '', balance: '', network: '' };
  for (const route of ['#/import_watch_address', '#/import_wallet', '#/create_wallet', '#/import_path', '#/ledger_address', '#/login', '#/guide', '#/import_wallet/step2']) {
    const state = await new TronLinkStateSnapshotCapability().getState(statePage(`${WALLET}${route}`, fresh));
    assert.equal(state.isUnlocked, false, route);
  }
});

test('a cleanup asked for while the session is starting stops the start: the browser does not come up afterwards', async () => {
  const manager = sessionManager();
  let opened;
  let closed = 0;
  // the start, as it is when the browser has opened: a context and a page are set
  manager.launchOnce = () => new Promise((resolve) => {
    opened = () => {
      manager.context = { close: async () => { closed++; } };
      manager.activePage = livePage(`${WALLET}#/home`);
      resolve({ sessionId: 's' });
    };
  });
  const starting = manager.launch({});
  const cleaning = manager.cleanup();
  let cleaned = false;
  cleaning.then(() => { cleaned = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(cleaned, false, 'not told as cleaned while the browser may still open');
  opened();
  await assert.rejects(starting, /stopped \(tl_cleanup\) while it was starting: the browser was closed/);
  assert.equal(await cleaning, true);
  assert.equal(closed >= 1, true);
  assert.equal(manager.hasActiveSession(), false);
  // and a new session can be started
  manager.launchOnce = async () => ({ sessionId: 't' });
  assert.deepEqual(await manager.launch({}), { sessionId: 't' });
});

// ── Active page ─────────────────────────────────────────

const livePage = (url, closed = false) => ({ url: () => url, isClosed: () => closed, bringToFront: async () => {}, goto: async () => {} });

test('once the active page has closed, work carries on in the wallet\'s page', () => {
  const manager = sessionManager();
  const popup = livePage(POPUP, true);
  const dapp = livePage('https://example.com/');
  const wallet = livePage(`${WALLET}#/home`);
  manager.context = { pages: () => [dapp, wallet] }; // a closed page is no longer listed
  manager.activePage = popup;
  assert.equal(manager.getPage(), wallet);
  manager.context = { pages: () => [] };
  manager.activePage = popup;
  assert.throws(() => manager.getPage(), /no open page left/);
});

test('a wallet screen is opened in the wallet\'s page, not in the web page that is active', async () => {
  const manager = sessionManager();
  const dapp = livePage('https://example.com/');
  const wallet = livePage(`${WALLET}#/home`);
  manager.context = { pages: () => [dapp, wallet] };
  manager.activePage = dapp;
  assert.equal(await manager.focusWalletPage(), wallet);
  assert.equal(manager.getPage(), wallet);

  // no wallet page open: a new one is opened on the wallet's home
  const opened = [];
  const fresh = { ...livePage('about:blank'), goto: async (url) => { opened.push(url); } };
  manager.context = { pages: () => [dapp], newPage: async () => fresh };
  manager.activePage = dapp;
  assert.equal(await manager.focusWalletPage(), fresh);
  assert.deepEqual(opened, [`${WALLET}#/home`]);
});

test('the active page gets the accessibility API core reads, which Playwright no longer provides', async () => {
  const manager = sessionManager();
  const nodes = [
    { nodeId: '1', backendDOMNodeId: 1, role: { value: 'RootWebArea' }, name: { value: 'TronLink' }, childIds: ['2'] },
    { nodeId: '2', backendDOMNodeId: 2, ignored: true, role: { value: 'none' }, childIds: ['3', '4', '6', '8', '9'] },
    { nodeId: '3', backendDOMNodeId: 3, role: { value: 'button' }, name: { value: 'Next' }, childIds: ['5'] },
    { nodeId: '5', backendDOMNodeId: 5, role: { value: 'StaticText' }, name: { value: 'Next' }, childIds: ['7'] },
    { nodeId: '7', role: { value: 'InlineTextBox' }, name: { value: 'Next' } },
    { nodeId: '4', backendDOMNodeId: 4, role: { value: 'generic' }, childIds: [] },
    { nodeId: '6', backendDOMNodeId: 6, role: { value: 'image' }, name: { value: 'logo' } },
    { nodeId: '8', backendDOMNodeId: 8, role: { value: 'paragraph' }, name: { value: '' } },
    { nodeId: '9', backendDOMNodeId: 9, role: { value: 'button' }, name: { value: 'Next' } },
  ];
  let detached = false;
  const marked = [];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'DOM.resolveNode') return { object: { objectId: `obj${params.backendNodeId}` } };
    if (method === 'Runtime.callFunctionOn') marked.push([params.objectId, params.arguments[0].value]);
    return {};
  };
  const page = {
    ...livePage(`${WALLET}#/home`),
    context: () => ({ newCDPSession: async () => ({ send, detach: async () => { detached = true; } }) }),
  };
  manager.context = { pages: () => [page] };
  manager.activePage = page;
  assert.deepEqual(await manager.getPage().accessibility.snapshot(), {
    role: 'WebArea',
    name: 'TronLink',
    children: [
      { role: 'button', name: 'Next', children: [{ role: 'text', name: 'Next' }] },
      { role: 'img', name: 'logo' },
      { role: 'paragraph', name: '' },
      { role: 'button', name: 'Next' },
    ],
  });
  assert.equal(detached, true);

  // Each element was marked in the page; core's references — given in tree order to the
  // roles it lists (not the paragraph) — are pointed at exactly those elements,
  // so two buttons with the same name stay apart
  const mark = (objectId) => marked.find(([id]) => id === objectId)[1];
  manager.setRefMap(new Map([
    ['e1', '[role="button"][aria-label="Next"], button:has-text("Next")'],
    ['e2', '[role="img"][aria-label="logo"], [role="img"]:has-text("logo")'],
    ['e3', '[role="button"][aria-label="Next"], button:has-text("Next")'],
    ['e4', '[role="link"]'], // nothing left to match: core's selector is kept
  ]));
  assert.equal(manager.resolveA11yRef('e1'), `css=[data-tl-ax~="${mark('obj3')}"] >> tlref=${mark('obj3')}`);
  assert.equal(manager.resolveA11yRef('e2'), `css=[data-tl-ax~="${mark('obj6')}"] >> tlref=${mark('obj6')}`);
  assert.equal(manager.resolveA11yRef('e3'), `css=[data-tl-ax~="${mark('obj9')}"] >> tlref=${mark('obj9')}`);
  assert.equal(manager.resolveA11yRef('e4'), '[role="link"]');

  // Taken for a caller, a snapshot's references are new ones: those handed out
  // before keep their elements, whoever looks at the page again
  const { withFreshRefs } = await import('../dist/session-manager.js');
  const coreRefs = new Map([['e1', '[role="button"]'], ['e2', '[role="img"]'], ['e3', '[role="button"]']]);
  const take = async () => { await manager.getPage().accessibility.snapshot(); manager.setRefMap(coreRefs); return 'tree'; };
  const first = await withFreshRefs(take);
  assert.equal(first.value, 'tree');
  const [a1, , a3] = [...first.renames.values()];
  const firstSelector = manager.resolveA11yRef(a3);
  assert.match(firstSelector, /^css=\[data-tl-ax~="(\d+-\d+)"\] >> tlref=\1$/);
  const second = await withFreshRefs(take);
  const [b1] = [...second.renames.values()];
  assert.notEqual(b1, a1);
  assert.equal(manager.resolveA11yRef(a3), firstSelector);
  assert.notEqual(manager.resolveA11yRef(b1), manager.resolveA11yRef(a1));
  // A reference is of the page its snapshot was taken of — also when the
  // active page changed before core handed its references over
  const other = { ...livePage(`${WALLET}#/home`), context: page.context };
  const during = await withFreshRefs(async () => {
    await manager.getPage().accessibility.snapshot();
    manager.activePage = other; // a popup became the active page meanwhile
    manager.setRefMap(coreRefs);
  });
  const [c1] = [...during.renames.values()];
  assert.equal(manager.resolveA11yRef(c1), undefined);
  assert.match(manager.a11yRefProblem(c1), /was given for another window than the active one .*nothing was done/);
  assert.match(manager.a11yRefProblem('e999'), /cannot resolve accessibility ref "e999"/);
  manager.activePage = page;
  assert.match(manager.resolveA11yRef(c1), />> tlref=/);
  assert.equal(manager.a11yRefProblem(c1), undefined);
  // references of the last 10 snapshots are kept; older ones are no longer known
  for (let i = 0; i < 8; i++) await withFreshRefs(take); // 11 snapshots with the three above
  assert.equal(manager.resolveA11yRef(a1), undefined);
  assert.notEqual(manager.resolveA11yRef(b1), undefined);
  manager.clearRefMap();
  assert.equal(manager.resolveA11yRef(b1), undefined);
});

test('screenshots are written readable by this user only', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const manager = sessionManager();
  const page = { ...livePage(`${WALLET}#/home`), screenshot: async () => Buffer.from('png'), viewportSize: () => ({ width: 1, height: 1 }) };
  manager.context = { pages: () => [page] };
  manager.activePage = page;
  const previous = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-shot-'));
  process.chdir(dir);
  try {
    const shot = await manager.screenshot({});
    assert.equal(fs.statSync(shot.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(shot.path)).mode & 0o777, 0o700);
    assert.equal(fs.readFileSync(shot.path, 'utf8'), 'png');
    // a whole page is as tall as the picture, not as the window
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x49484452, 12);
    png.writeUInt32BE(1280, 16);
    png.writeUInt32BE(2436, 20);
    page.screenshot = async () => png;
    const whole = await manager.screenshot({ fullPage: true });
    assert.deepEqual([whole.width, whole.height], [1280, 2436]);
  } finally {
    process.chdir(previous);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanup resets the session even when the browser is already gone', async () => {
  const manager = sessionManager();
  manager.context = { close: async () => { throw new Error('Target page, context or browser has been closed'); }, pages: () => [] };
  manager.activePage = livePage(`${WALLET}#/home`, true);
  manager.sessionId = 's';
  assert.equal(await manager.cleanup(), true);
  assert.equal(manager.hasActiveSession(), false);
  assert.equal(manager.getSessionId(), undefined);
});

test('a screenshot of a page that is not open fails instead of showing the active page', async () => {
  const manager = sessionManager();
  const wallet = { ...livePage(`${WALLET}#/home`), screenshot: async () => Buffer.from('png'), viewportSize: () => null };
  manager.context = { pages: () => [wallet] };
  manager.activePage = wallet;
  await assert.rejects(manager.screenshot({ target: 'dapp' }), /No dapp page is open/);
});
