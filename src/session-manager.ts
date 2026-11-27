import { chromium, selectors, type Browser, type BrowserContext, type Page } from 'playwright';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ISessionManager,
  SessionState,
  SessionMetadata,
  SessionLaunchInput,
  SessionLaunchResult,
  SessionScreenshotOptions,
  ScreenshotResult,
  TabRole,
  TrackedPage,
  EnvironmentMode,
  StateSnapshot,
  BuildCapability,
  FixtureCapability,
  ChainCapability,
  ContractSeedingCapability,
  StateSnapshotCapability,
  MockServerCapability,
  MultiSigCapability,
  OnChainCapability,
  GasFreeCapability,
} from '@tronlink/tronlink-mcp-core';
import {
  generateSessionId,
  LIMITS,
  SCREENSHOT_DIR,
  TRONLINK_URLS,
} from '@tronlink/tronlink-mcp-core';
import {
  resolveExtensionId,
  waitForExtensionReady,
} from '@tronlink/tronlink-mcp-core';

/** A node of the accessibility tree, in the shape Playwright's removed `page.accessibility.snapshot()` returned. */
interface AccessibilityNode {
  role: string;
  name: string;
  children?: AccessibilityNode[];
}

/** An element of an accessibility snapshot: its role, and the mark it was given in the page (see accessibilitySnapshot). */
interface SnapshotElement { role: string; selector?: string; mark?: string }
/** The elements of a page's last accessibility snapshot, in tree order, each with a selector for exactly that element. */
const snapshotElements = new WeakMap<Page, SnapshotElement[]>();
/** The roles core gives a reference to (its INCLUDED_ROLES): only their elements are marked. */
const REFERENCED_ROLES = new Set(['button', 'checkbox', 'combobox', 'dialog', 'heading', 'img', 'link', 'list', 'listbox', 'listitem', 'menuitem',
  'navigation', 'option', 'radio', 'tab', 'tabpanel', 'textbox']);
/** What an accessibility reference stands for: an element (its selector, and its mark) of one page. */
interface RefTarget { selector: string; page?: Page; mark?: string }
let snapshotCount = 0;

/** How many snapshots' references stay usable (an element keeps as many marks). */
const KEPT_SNAPSHOTS = 10;
/**
 * Set while a snapshot is taken for a caller: the references core gave (e1,
 * e2, …), each with the one the caller gets, and the page the snapshot was
 * taken of with its elements — the active page may be another by the time
 * core hands over its references.
 */
const snapshotContext = new AsyncLocalStorage<{ renames: Map<string, string>; page?: Page; elements?: SnapshotElement[] }>();

/**
 * Take a snapshot (`take`) whose references are new ones: core numbers each
 * snapshot's from e1, so that a later snapshot would turn a reference already
 * handed out to another element. Returns what `take` returned, and core's
 * reference → the one to show.
 */
export async function withFreshRefs<T>(take: () => Promise<T>): Promise<{ value: T; renames: Map<string, string> }> {
  const renames = new Map<string, string>();
  return { value: await snapshotContext.run({ renames }, take), renames };
}

/**
 * The selector of an accessibility reference finds the element a snapshot
 * gave a mark. The mark is on the element twice: as an attribute
 * (data-tl-ax), which Playwright's own CSS looks up — also inside the page's
 * components (open shadow trees) — and as a property (__tlAx), which a copy
 * the page makes of the element (cloneNode: a duplicated row) does not get.
 * The "tlref" part of the selector keeps the element only if it has the
 * property: the reference stands for the element itself, wherever it is used
 * (clicking, typing, waiting for it).
 */
const REF_ENGINE = 'tlref';
const refSelector = (mark: string) => `css=[data-tl-ax~="${mark}"] >> ${REF_ENGINE}=${mark}`;
let refEngineRegistered: Promise<void> | undefined;
/** Registered once, before the browser is launched (Playwright wants it before a page exists). */
function registerRefEngine(): Promise<void> {
  refEngineRegistered ??= selectors.register(REF_ENGINE, () => ({
    query(root: Element | Document, mark: string) {
      return this.queryAll(root, mark)[0];
    },
    // A filter: the element asked about, if the mark is its own
    queryAll(root: Element | Document, mark: string) {
      return ((root as unknown as { __tlAx?: string[] }).__tlAx ?? []).includes(mark) ? [root] : [];
    },
  }));
  return refEngineRegistered;
}

/**
 * The page a tool call works on, from its start to its end: a call reads the
 * page several times (the state, the test ids, the accessibility tree), and
 * another call may make another page the active one meanwhile. A page this
 * call itself switches to becomes its page.
 */
const callPage = new AsyncLocalStorage<{ page: Page | undefined; first?: Page }>();

/** As deep as core keeps the tree (LIMITS.MAX_A11Y_DEPTH); deeper nodes get no reference. */
const MAX_REFERENCED_DEPTH = LIMITS.MAX_A11Y_DEPTH;
/** The address of the blank page the clipboard is read from: reserved, so it is no real site (the page is served by the browser itself). */
const CLIPBOARD_READER_ORIGIN = 'https://clipboard.invalid';

/**
 * Chromium's accessibility tree for `page`, without ignored and purely
 * structural nodes. Each element in it is marked in the page (data-tl-ax), so
 * that a reference to it can find that very element again — core's own
 * selectors (role and visible text) miss an <input>, and cannot tell two
 * elements with the same name apart.
 */
async function accessibilitySnapshot(page: Page): Promise<AccessibilityNode | null> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as {
      nodes: Array<{
        nodeId: string; ignored?: boolean; role?: { value?: string }; name?: { value?: string };
        childIds?: string[]; backendDOMNodeId?: number;
      }>;
    };
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const generation = ++snapshotCount;
    const elements: SnapshotElement[] = [];
    const marks: Array<Promise<unknown>> = [];
    // A node that says nothing itself is replaced by its children
    const build = (id: string, depth: number): AccessibilityNode[] => {
      const node = byId.get(id);
      if (!node) return [];
      const role = node.role?.value ?? '';
      if (role === 'InlineTextBox') return [];
      const says = !(node.ignored || !role || role === 'none' || role === 'generic');
      const named = ({ StaticText: 'text', image: 'img', RootWebArea: 'WebArea' } as Record<string, string>)[role] ?? role;
      const referenced = says && REFERENCED_ROLES.has(named.toLowerCase()) && depth <= MAX_REFERENCED_DEPTH;
      if (referenced && node.backendDOMNodeId === undefined) {
        elements.push({ role: named.toLowerCase() }); // keeps the order; core's own selector is used for it
      } else if (referenced) {
        const mark = `${generation}-${elements.length}`;
        // Added to the marks of earlier snapshots, which their references still use
        elements.push({ role: named.toLowerCase(), selector: refSelector(mark), mark });
        marks.push(
          cdp.send('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId })
            .then(({ object }) => cdp.send('Runtime.callFunctionOn', {
              objectId: object.objectId,
              functionDeclaration: 'function (mark, kept) { if (!this.setAttribute) return; ' +
                'const marks = (this.getAttribute("data-tl-ax") || "").split(" ").filter(Boolean); marks.push(mark); ' +
                'this.setAttribute("data-tl-ax", marks.slice(-kept).join(" ")); ' +
                'this.__tlAx = (this.__tlAx || []).concat(mark).slice(-kept); }',
              arguments: [{ value: mark }, { value: KEPT_SNAPSHOTS }],
            }))
            .catch(() => {}), // not an element, or gone already: its reference will simply not be found
        );
      }
      const children = (node.childIds ?? []).flatMap((child) => build(child, says ? depth + 1 : depth));
      if (!says) return children;
      return [{ role: named, name: node.name?.value ?? '', ...(children.length > 0 ? { children } : {}) }];
    };
    const tree = nodes.length > 0 ? build(nodes[0].nodeId, 0)[0] ?? null : null;
    await Promise.all(marks);
    snapshotElements.set(page, elements);
    const context = snapshotContext.getStore();
    if (context) Object.assign(context, { page, elements });
    return tree;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/**
 * Core's tl_accessibility_snapshot and tl_describe_screen read
 * `page.accessibility.snapshot()`, which current Playwright no longer has —
 * they would report an empty page. Give the page that API back.
 */
function withAccessibility(page: Page): Page {
  const target = page as Page & { accessibility?: { snapshot: () => Promise<AccessibilityNode | null> } };
  if (!target.accessibility) target.accessibility = { snapshot: () => accessibilitySnapshot(page) };
  return page;
}

export interface TronLinkSessionManagerConfig {
  extensionPath: string;
  mode?: EnvironmentMode;
  headless?: boolean;
  slowMo?: number;
  browserArgs?: string[];
  capabilities?: {
    build?: BuildCapability;
    fixture?: FixtureCapability;
    chain?: ChainCapability;
    contractSeeding?: ContractSeedingCapability;
    stateSnapshot?: StateSnapshotCapability;
    mockServer?: MockServerCapability;
    multiSig?: MultiSigCapability;
    onChain?: OnChainCapability;
    gasFree?: GasFreeCapability;
  };
}

/**
 * TronLink session manager implementation.
 * Manages browser lifecycle, page tracking, and extension interaction.
 */
/** Info about the last browser dialog that was auto-handled. */
export interface DialogRecord {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  url: string;
  timestamp: string;
  action: 'accepted' | 'dismissed';
}

export class TronLinkSessionManager implements ISessionManager {
  private config: TronLinkSessionManagerConfig;
  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  /** The pages the clipboard is being read through (see readClipboard). */
  private clipboardReaders = new Set<Page>();
  private openPagesOrClosed(): Page[] {
    return (this.context?.pages() ?? []).filter((page) => !this.clipboardReaders.has(page));
  }

  /** The active page, as other calls see it once this one has ended. */
  private currentPage: Page | undefined;

  /** The active page — for a call under way, the one it started on or switched to (see callPage). */
  private get activePage(): Page | undefined {
    const own = callPage.getStore();
    return own ? own.page : this.currentPage;
  }

  private set activePage(page: Page | undefined) {
    this.currentPage = page;
    const own = callPage.getStore();
    if (own) own.page = page;
  }

  /** Run a tool call on the page that is active as it starts, whatever other calls switch to meanwhile. */
  withCallPage<T>(run: () => Promise<T>): Promise<T> {
    return callPage.run({ page: this.currentPage }, run);
  }
  private sessionId: string | undefined;
  private extensionId: string | undefined;
  private sessionState: SessionState | undefined;
  private sessionMetadata: SessionMetadata | undefined;
  private refMap: Map<string, RefTarget> = new Map();
  /** References handed out so far, and those of each snapshot kept (oldest first). */
  private refCount = 0;
  private refSnapshots: string[][] = [];
  private mode: EnvironmentMode;
  private userDataDir: string | undefined;
  private launching = false;
  /** The start under way, if any, and whether a cleanup has asked for it to stop. */
  private launchRun: Promise<SessionLaunchResult> | undefined;
  private stopRequested = false;
  /** Recent browser dialogs that were auto-handled (kept last 20). */
  private dialogHistory: DialogRecord[] = [];

  constructor(config: TronLinkSessionManagerConfig) {
    this.config = config;
    this.mode = config.mode || 'prod';
  }

  // ── Session lifecycle ──────────────────────────────

  hasActiveSession(): boolean {
    return !!(this.context && this.activePage);
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  getSessionState(): SessionState | undefined {
    return this.sessionState;
  }

  getSessionMetadata(): SessionMetadata | undefined {
    return this.sessionMetadata;
  }

  async launch(input: SessionLaunchInput): Promise<SessionLaunchResult> {
    if (this.hasActiveSession()) {
      throw new Error('Session already running');
    }
    if (this.launching) {
      throw new Error('Session launch already in progress');
    }

    this.launching = true;
    this.stopRequested = false;
    this.launchRun = (async () => {
      try {
        const result = await this.launchOnce(input);
        this.assertNotStopped();
        return result;
      } catch (error) {
        // A half-started session would leave the browser and its profile
        // directory behind, out of reach of tl_cleanup — tear it down now.
        await this.teardown();
        throw error;
      } finally {
        this.launching = false;
        this.launchRun = undefined;
      }
    })();
    return this.launchRun;
  }

  /** A cleanup asked for while the session starts stops the start: the browser it opened is closed, not left running. */
  private assertNotStopped(): void {
    if (this.stopRequested) throw new Error('The session was stopped (tl_cleanup) while it was starting: the browser was closed.');
  }

  private async launchOnce(input: SessionLaunchInput): Promise<SessionLaunchResult> {
    const extensionPath =
      input.extensionPath || this.config.extensionPath;

    if (!extensionPath) {
      throw new Error('No TronLink extension build found. Set TRONLINK_EXTENSION_PATH to its build directory.');
    }
    if (!fs.existsSync(extensionPath)) {
      throw new Error(`Extension path does not exist: ${extensionPath}`);
    }

    // Start chain if requested
    if (input.startChain) {
      const chainCap = this.config.capabilities?.chain;
      if (chainCap && !chainCap.isRunning()) {
        await chainCap.start();
      }
    }

    // Start fixture server if needed
    if (input.fixture) {
      const fixtureCap = this.config.capabilities?.fixture;
      if (fixtureCap) {
        const state =
          input.fixture === 'default'
            ? fixtureCap.getDefaultState()
            : input.fixture === 'onboarding'
              ? fixtureCap.getOnboardingState()
              : fixtureCap.resolvePreset(input.fixture);
        await fixtureCap.start(
          input.fixtureData ? { ...state, data: input.fixtureData } : state,
        );
      }
    }

    // Launch browser with TronLink extension using persistent context
    // (extensions only work with launchPersistentContext in Playwright)
    const headless = input.headless ?? this.config.headless ?? false;

    const launchArgs = [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      '--no-first-run',
      '--lang=en-US',
      '--disable-default-apps',
      '--disable-popup-blocking',
      ...(this.config.browserArgs || []),
    ];

    this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-mcp-'));

    await registerRefEngine();
    this.context = await chromium.launchPersistentContext(this.userDataDir, {
      headless,
      // Playwright's default headless browser (the headless shell) cannot load
      // extensions; the full Chromium, in its own headless mode, can
      ...(headless ? { channel: 'chromium' } : {}),
      args: launchArgs,
      // TronLink takes its language from the browser's: the flow recipes find
      // buttons and fields by their English text
      locale: 'en-US',
      slowMo: this.config.slowMo,
    });

    this.assertNotStopped();
    // Auto-handle browser dialogs (alert/confirm/prompt/beforeunload)
    // to prevent them from blocking Playwright operations.
    this.installContextDialogHandler(this.context);

    // Core's ID is the second the session started: two sessions started in the
    // same second (in one working directory) would share their recorded steps
    this.sessionId = `${generateSessionId()}-${randomBytes(3).toString('hex')}`;

    // Resolve extension ID
    this.extensionId = await resolveExtensionId(this.context);

    // Navigate to extension popup
    const page =
      this.context.pages()[0] || (await this.context.newPage());
    this.activePage = page;

    // Wait for extension to be ready. A page that never renders is a failed
    // launch (launch() then closes the browser), not a session to work in.
    if (!(await waitForExtensionReady(page, this.extensionId))) {
      throw new Error(
        `TronLink's page did not load (${extensionPath}). The browser was closed; check the extension build and try again.`,
      );
    }

    // Update session state
    this.sessionState = {
      sessionId: this.sessionId,
      isActive: true,
      startedAt: new Date().toISOString(),
      extensionId: this.extensionId,
      environment: this.mode,
      browserConnected: true,
    };

    this.sessionMetadata = {
      schemaVersion: 1,
      sessionId: this.sessionId,
      createdAt: new Date().toISOString(),
      flowTags: [],
      tags: [],
    };

    const chainCap = this.config.capabilities?.chain;

    return {
      sessionId: this.sessionId,
      extensionId: this.extensionId,
      extensionUrl: `chrome-extension://${this.extensionId}/popup/popup.html#/home`,
      chainRunning: chainCap?.isRunning() || false,
    };
  }

  /**
   * Stop the session. One that is still starting is stopped as it starts:
   * the start is told, waited for (the browser may be opening this moment),
   * and what it opened is closed — "cleaned" is not told of a browser that
   * then comes up all the same.
   */
  async cleanup(): Promise<boolean> {
    if (this.launchRun) {
      this.stopRequested = true;
      await this.launchRun.catch(() => {});
    }
    return this.teardown();
  }

  private async teardown(): Promise<boolean> {
    this.clipboardReaders.clear();
    try {
      // Stop capabilities
      if (this.config.capabilities?.fixture) {
        try {
          await this.config.capabilities.fixture.stop();
        } catch { /* best effort */ }
      }
      if (this.config.capabilities?.chain?.isRunning()) {
        try {
          await this.config.capabilities.chain.stop();
        } catch { /* best effort */ }
      }
      if (this.config.capabilities?.mockServer?.isRunning()) {
        try {
          await this.config.capabilities.mockServer.stop();
        } catch { /* best effort */ }
      }

      // Close browser context (persistent context manages the browser). A
      // browser that is already gone — closed by hand, or crashed — must not
      // keep the session from being reset, or tl_launch would be refused for good
      try {
        if (this.context) {
          await this.context.close();
        } else if (this.browser) {
          await this.browser.close();
        }
      } catch { /* best effort */ }

      // Clean up temp user data directory
      if (this.userDataDir) {
        try {
          fs.rmSync(this.userDataDir, { recursive: true, force: true });
        } catch { /* best effort */ }
      }

      // Reset state
      this.browser = undefined;
      this.context = undefined;
      this.activePage = undefined;
      this.sessionId = undefined;
      this.extensionId = undefined;
      this.sessionState = undefined;
      this.sessionMetadata = undefined;
      this.userDataDir = undefined;
      this.clearRefMap();
      this.dialogHistory = [];

      return true;
    } catch {
      return false;
    }
  }

  // ── Page management ────────────────────────────────

  getPage(): Page {
    const own = callPage.getStore();
    if (!this.activePage) {
      throw new Error('No active page. Call tl_launch first.');
    }
    // TronLink's confirmation popup closes itself once it is answered: carry
    // on in the wallet's page, or in whatever is still open
    if (this.activePage.isClosed()) {
      const open = this.openPages();
      const fallback = open.find((p) => this.classifyPageRole(p) === 'extension') ?? open[0];
      if (!fallback) {
        throw new Error('The browser has no open page left. Call tl_cleanup, then tl_launch.');
      }
      // For this call; for the calls that follow too, unless another call has
      // made another page the active one meanwhile
      if (own) own.page = fallback;
      if (!own || !this.currentPage || this.currentPage.isClosed()) this.currentPage = fallback;
    }
    if (own) own.first ??= this.activePage;
    return withAccessibility(this.activePage);
  }

  /**
   * The active page as the calls that follow will find it: what the call
   * last ended set, not the page a call under way started on (see callPage),
   * and with no other taken in its place if it has closed (as getPage does).
   */
  currentActivePage(): Page | undefined {
    return this.currentPage;
  }

  /** Whether `page` is one of the wallet's own (the extension's), not a site's. */
  isWalletOwnPage(page: Page): boolean {
    return this.extensionId !== undefined && page.url().startsWith(`chrome-extension://${this.extensionId}/`);
  }

  /**
   * The page the call under way first worked on. If it has closed since (a
   * popup that closed itself), the call went on in another page: what it
   * read is of two pages, or of a page that was going.
   */
  firstPageOfCall(): Page | undefined {
    return callPage.getStore()?.first;
  }

  /**
   * Make one of the wallet's own pages the active page: the one already open,
   * or a new one. Wallet screens (home, send, …) are routes of that page —
   * opened in a dApp's tab, the route would only change that site's address.
   */
  async focusWalletPage(): Promise<Page> {
    // popup.html: TronLink's other pages (multi_sign.html, for voting and
    // multisig) have routes of their own, where "#/transfer/step1" is no screen
    const isWalletPage = (p: Page) => !p.isClosed() && p.url().startsWith(this.getExtensionBaseUrl());
    const current = this.getPage();
    if (isWalletPage(current)) return current;
    const existing = this.getContext().pages().find(isWalletPage);
    const page = existing ?? (await this.getContext().newPage());
    if (!existing) await page.goto(`${this.getExtensionBaseUrl()}${TRONLINK_URLS.POPUP_HOME}`);
    this.activePage = page;
    await page.bringToFront();
    return page;
  }

  setActivePage(page: Page): void {
    this.activePage = page;
  }

  /** The pages that are open (not the one the clipboard is read through). */
  openPages(): Page[] {
    return (this.context?.pages() ?? []).filter((page) => !page.isClosed() && !this.clipboardReaders.has(page));
  }

  /** The pages a reading tool reads besides the active one: the one a screenshot is asked of, the wallet's for its state. */
  pagesReadBy(tool: string, target: unknown): Page[] {
    try {
      if (tool === 'screenshot' && typeof target === 'string') return [this.getTargetPage(target)];
      if (tool === 'get_state' || tool === 'describe_screen') return this.openPages().filter((page) => this.classifyPageRole(page) === 'extension');
    } catch {
      // no such page: the call says so itself
    }
    return [];
  }

  getTrackedPages(): TrackedPage[] {
    if (!this.context) return [];

    // (the page the clipboard is read through, open for a moment, is no tab to switch to or to navigate)
    return this.openPagesOrClosed().map((page) => ({
      page,
      role: this.classifyPageRole(page),
      url: page.url(),
    }));
  }

  classifyPageRole(page: Page, extId?: string): TabRole {
    const url = page.url();
    const extensionId = extId || this.extensionId;

    if (!extensionId) return 'other';

    if (url.startsWith(`chrome-extension://${extensionId}/`)) {
      return this.isNotificationUrl(url, extensionId) ? 'notification' : 'extension';
    }

    if (
      url.startsWith('http://') ||
      url.startsWith('https://') ||
      url.startsWith('file://')
    ) {
      return 'dapp';
    }

    return 'other';
  }

  /**
   * Whether `url` is TronLink's approval popup. Only the extension's own pages
   * count: a web page with "notification" in its URL must never be taken for
   * the wallet and have its buttons clicked as if it were.
   */
  private isNotificationUrl(url: string, extensionId = this.extensionId): boolean {
    if (!extensionId) return false;
    const prefix = `chrome-extension://${extensionId}/`;
    if (!url.startsWith(prefix)) return false;
    const rest = url.slice(prefix.length);
    return rest.includes('secondary_popup') || rest.includes('notification');
  }

  getContext(): BrowserContext {
    if (!this.context) {
      throw new Error('No browser context. Call tl_launch first.');
    }
    return this.context;
  }

  // ── Extension state ────────────────────────────────

  async getExtensionState(): Promise<StateSnapshot> {
    const page = this.getPage();
    const url = page.url();
    const capability = this.config.capabilities?.stateSnapshot;
    if (capability) return capability.getState(page);
    // A web page's text is not the wallet's state
    if (this.classifyPageRole(page) === 'dapp' || this.classifyPageRole(page) === 'other') {
      return { currentScreen: 'unknown', currentUrl: url, isUnlocked: false };
    }

    // Try to extract state from the page
    const stateSnapshot: StateSnapshot = {
      currentScreen: this.detectScreenFromUrl(url),
      currentUrl: url,
      isUnlocked: false,
    };

    try {
      // Check if extension is loaded and get basic state from page
      const pageState = await page.evaluate(() => {
        // Try to read state from the DOM or window object
        const root = document.getElementById('root');
        const isLoaded = !!(root && root.children.length > 0);

        // Detect if on login screen by checking for password inputs
        const hasPasswordInput =
          document.querySelector('input[type="password"]') !== null;

        // Try to get address from the page (TronLink often shows it)
        const addressEl = document.querySelector(
          '[class*="address"], [class*="account"]',
        );
        const addressText = addressEl?.textContent?.trim() || '';

        // Try to detect balance text
        const balanceEl = document.querySelector(
          '[class*="balance"], [class*="amount"]',
        );
        const balanceText = balanceEl?.textContent?.trim() || '';

        return {
          isLoaded,
          hasPasswordInput,
          addressText,
          balanceText,
          title: document.title,
        };
      });

      stateSnapshot.isUnlocked =
        pageState.isLoaded && !pageState.hasPasswordInput;

      // Extract TRON address (T-prefix, 34 chars)
      const tronAddrMatch = pageState.addressText.match(/T[A-Za-z1-9]{33}/);
      if (tronAddrMatch) {
        stateSnapshot.accountAddress = tronAddrMatch[0];
      }

      // Extract balance
      const balanceMatch = pageState.balanceText.match(
        /[\d,.]+\s*(?:TRX|trx)/,
      );
      if (balanceMatch) {
        stateSnapshot.balanceTrx = balanceMatch[0]
          .replace(/[,\s]|TRX|trx/g, '')
          .trim();
      }
    } catch {
      // Page might not be accessible
    }

    return stateSnapshot;
  }

  // ── Accessibility references ───────────────────────

  /**
   * Core assigns references (e1, e2, …) in tree order to the elements whose
   * role it lists, with a selector made of role and visible text. Point each
   * reference at the element itself instead, as marked by the snapshot, in
   * the page the snapshot was taken of.
   */
  setRefMap(map: Map<string, string>): void {
    const context = snapshotContext.getStore();
    const page = context?.page ?? this.activePage;
    const elements = context?.elements ?? ((page && snapshotElements.get(page)) || []);
    const precise = new Map<string, RefTarget>();
    let next = 0;
    for (const [ref, selector] of map) {
      const role = /^\[role="([^"]+)"\]/.exec(selector)?.[1];
      // Elements whose role core gives no reference are passed over
      while (next < elements.length && elements[next].role !== role) next++;
      const element = next < elements.length ? elements[next++] : undefined;
      precise.set(ref, element?.selector ? { selector: element.selector, page, mark: element.mark } : { selector, page });
    }
    if (!context) {
      this.refMap = precise;
      return;
    }
    // New references for this snapshot's elements: the earlier ones keep
    // pointing at the elements they were given for (gone, they are not found)
    const names: string[] = [];
    for (const [ref, target] of precise) {
      const name = `e${++this.refCount}`;
      context.renames.set(ref, name);
      this.refMap.set(name, target);
      names.push(name);
    }
    this.refSnapshots.push(names);
    for (const old of this.refSnapshots.splice(0, Math.max(0, this.refSnapshots.length - KEPT_SNAPSHOTS))) {
      for (const name of old) this.refMap.delete(name);
    }
  }

  getRefMap(): Map<string, string> {
    return new Map([...this.refMap].map(([ref, target]) => [ref, target.selector]));
  }

  clearRefMap(): void {
    this.refMap.clear();
    this.refSnapshots = [];
  }

  /** The selector of a reference's element — in the page it was given for: not known in another. */
  resolveA11yRef(ref: string): string | undefined {
    return this.a11yRefProblem(ref) === undefined ? this.refMap.get(ref)?.selector : undefined;
  }

  /** Why a reference cannot be used now, if it cannot: not known (any more), or given for another page than the active one. */
  a11yRefProblem(ref: string): string | undefined {
    const target = this.refMap.get(ref);
    if (!target) return `cannot resolve accessibility ref "${ref}". Run tl_accessibility_snapshot first.`;
    let active: Page | undefined;
    try {
      active = this.getPage();
    } catch {
      active = undefined;
    }
    if (target.page && target.page !== active) {
      return `accessibility ref "${ref}" was given for another window than the active one` +
        `${target.page.isClosed() ? ' (closed since)' : ` (${target.page.url()})`}: nothing was done. Switch to that window, or take a snapshot of this one.`;
    }
    return undefined;
  }

  // ── Navigation ─────────────────────────────────────

  async navigateToHome(): Promise<void> {
    const page = await this.focusWalletPage();
    const baseUrl = this.getExtensionBaseUrl();
    await page.goto(`${baseUrl}${TRONLINK_URLS.POPUP_HOME}`);
    await page.waitForLoadState('domcontentloaded');
  }

  async navigateToSettings(): Promise<void> {
    const page = await this.focusWalletPage();
    const baseUrl = this.getExtensionBaseUrl();
    await page.goto(`${baseUrl}${TRONLINK_URLS.POPUP_SETTINGS}`);
    await page.waitForLoadState('domcontentloaded');
  }

  async navigateToUrl(url: string): Promise<Page> {
    // Only web pages and this extension's own pages may be opened. Other
    // schemes (file:, chrome:, data:, javascript:, other extensions) would let
    // a caller read local files or browser internals through the page tools.
    const extensionPrefix = this.extensionId ? `chrome-extension://${this.extensionId}/` : undefined;
    const isExtensionUrl = !!extensionPrefix && url.startsWith(extensionPrefix);
    if (!isExtensionUrl) {
      let protocol: string | undefined;
      try {
        protocol = new URL(url).protocol;
      } catch {
        // not a valid absolute URL
      }
      if (protocol !== 'http:' && protocol !== 'https:') {
        throw new Error(`Navigation blocked: only http(s) URLs and TronLink extension pages are allowed (got "${url}")`);
      }
    }

    // For extension URLs, reuse the current page to avoid page accumulation
    if (isExtensionUrl) {
      const page = this.getPage();
      await page.goto(url);
      await page.waitForLoadState('domcontentloaded');
      return page;
    }

    // For external URLs (dApps), check if there's an existing dapp page to reuse
    // — the active one first: with two web pages open, the one switched to
    // is the one that goes on, not the first that was opened (and what it held)
    const active = this.activePage;
    const existingPages = this.getTrackedPages();
    const isWebPage = (p: TrackedPage) => p.role === 'dapp' && !p.url.startsWith('chrome-extension://') && !p.page.isClosed();
    const dappPage = existingPages.find((p) => p.page === active && isWebPage(p)) ?? existingPages.find(isWebPage);
    if (dappPage) {
      await dappPage.page.goto(url);
      this.activePage = dappPage.page;
      return dappPage.page;
    }

    // Create new page for new dApp navigation
    const page = await this.context!.newPage();
    await page.goto(url);
    this.activePage = page;
    return page;
  }

  async navigateToNotification(): Promise<Page> {
    // Look for existing notification page
    const pages = this.context!.pages();
    for (const p of pages) {
      if (this.isNotificationUrl(p.url())) {
        this.activePage = p;
        await p.bringToFront();
        return p;
      }
    }

    // Navigate to the secondary popup
    const page = await this.context!.newPage();
    const baseUrl = `chrome-extension://${this.extensionId}`;
    await page.goto(`${baseUrl}/secondary_popup/secondary_popup.html`);
    this.activePage = page;
    return page;
  }

  /** Wait for the notification popup, and make it the active page. */
  async waitForNotificationPage(timeoutMs: number): Promise<Page> {
    const popup = await this.findNotificationPage(timeoutMs);
    this.activePage = popup;
    await popup.bringToFront();
    return popup;
  }

  /**
   * Wait for the notification popup, without switching to it. Gives up once
   * `timeoutMs` is over, or once `cancelled` says the caller no longer waits.
   */
  async findNotificationPage(timeoutMs: number, cancelled: () => boolean = () => false): Promise<Page> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const popup = this.context!.pages().find((p) => !p.isClosed() && this.isNotificationUrl(p.url()));
      if (popup) return popup;
      if (cancelled()) throw new Error('the wait was cancelled by the client');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Notification page did not appear within ${timeoutMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, 100)));
    }
  }

  // ── Screenshots ────────────────────────────────────

  async screenshot(
    options: SessionScreenshotOptions,
  ): Promise<ScreenshotResult> {
    const page = this.getTargetPage(options.target || 'active');

    // A screenshot shows whatever the wallet shows — a backup phrase included.
    // Like the recorded steps, it is kept readable by this user only.
    const screenshotDir = path.resolve(SCREENSHOT_DIR);
    fs.mkdirSync(screenshotDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(screenshotDir, 0o700);

    // Two screenshots taken in the same millisecond must not share a file
    const filename = `tl-${Date.now()}-${randomBytes(3).toString('hex')}.png`;
    const filePath = path.join(screenshotDir, filename);

    const buffer = await page.screenshot({ fullPage: options.fullPage });
    fs.writeFileSync(filePath, buffer, { mode: 0o600 });

    const base64 = buffer.toString('base64');

    // Get viewport dimensions
    const viewport = page.viewportSize() || { width: 0, height: 0 };
    // The picture's own size (a PNG's header holds it): a whole page is taller than the window
    const isPng = buffer.length >= 24 && buffer.readUInt32BE(12) === 0x49484452;

    return {
      path: filePath,
      base64,
      width: isPng ? buffer.readUInt32BE(16) : viewport.width,
      height: isPng ? buffer.readUInt32BE(20) : viewport.height,
    };
  }

  // ── Capabilities ───────────────────────────────────

  getBuildCapability(): BuildCapability | undefined {
    return this.config.capabilities?.build;
  }

  getFixtureCapability(): FixtureCapability | undefined {
    return this.config.capabilities?.fixture;
  }

  getChainCapability(): ChainCapability | undefined {
    return this.config.capabilities?.chain;
  }

  getContractSeedingCapability(): ContractSeedingCapability | undefined {
    return this.config.capabilities?.contractSeeding;
  }

  getStateSnapshotCapability(): StateSnapshotCapability | undefined {
    return this.config.capabilities?.stateSnapshot;
  }

  getMockServerCapability(): MockServerCapability | undefined {
    return this.config.capabilities?.mockServer;
  }

  getMultiSigCapability(): MultiSigCapability | undefined {
    return this.config.capabilities?.multiSig;
  }

  getOnChainCapability(): OnChainCapability | undefined {
    return this.config.capabilities?.onChain;
  }

  getGasFreeCapability(): GasFreeCapability | undefined {
    return this.config.capabilities?.gasFree;
  }

  // ── Environment ────────────────────────────────────

  getEnvironmentMode(): EnvironmentMode {
    return this.mode;
  }

  setContext(
    context: 'e2e' | 'prod',
    _options?: Record<string, unknown>,
  ): void {
    if (this.hasActiveSession()) {
      throw new Error(
        'Cannot switch context while session is active.',
      );
    }
    this.mode = context;
  }

  getContextInfo() {
    const capabilities: string[] = [];
    if (this.config.capabilities?.build) capabilities.push('build');
    if (this.config.capabilities?.fixture) capabilities.push('fixture');
    if (this.config.capabilities?.chain) capabilities.push('chain');
    if (this.config.capabilities?.contractSeeding)
      capabilities.push('contractSeeding');
    if (this.config.capabilities?.stateSnapshot)
      capabilities.push('stateSnapshot');
    if (this.config.capabilities?.mockServer)
      capabilities.push('mockServer');
    if (this.config.capabilities?.multiSig)
      capabilities.push('multiSig');
    if (this.config.capabilities?.onChain)
      capabilities.push('onChain');
    if (this.config.capabilities?.gasFree)
      capabilities.push('gasFree');

    return {
      currentContext: this.mode,
      hasSession: this.hasActiveSession(),
      sessionId: this.sessionId,
      capabilities,
      canSwitchContext: !this.hasActiveSession(),
    };
  }

  // ── Private helpers ────────────────────────────────

  /**
   * Install automatic dialog handlers on a BrowserContext.
   *
   * Handles all browser-native dialogs (alert, confirm, prompt, beforeunload)
   * that would otherwise block all Playwright operations indefinitely.
   *
   * Strategy:
   * - alert / beforeunload → accept (dismiss the dialog)
   * - confirm → accept (click OK)
   * - prompt → accept with empty string
   *
   * All handled dialogs are recorded in dialogHistory for debugging.
   * Also installs handler on every new page via the 'page' event.
   */
  private installContextDialogHandler(context: BrowserContext): void {
    // Handle dialogs on all existing pages
    for (const page of context.pages()) {
      this.installPageDialogHandler(page);
    }

    // Handle dialogs on any future pages
    context.on('page', (page) => {
      this.installPageDialogHandler(page);
    });
  }

  private installPageDialogHandler(page: Page): void {
    page.on('dialog', async (dialog) => {
      const record: DialogRecord = {
        type: dialog.type() as DialogRecord['type'],
        message: dialog.message(),
        url: page.url(),
        timestamp: new Date().toISOString(),
        action: 'accepted',
      };

      try {
        // Accept all dialogs to unblock the page
        await dialog.accept();
      } catch {
        // If accept fails (e.g. dialog already dismissed), try dismiss
        try {
          await dialog.dismiss();
          record.action = 'dismissed';
        } catch {
          // Dialog already gone, ignore
        }
      }

      // Store in history (keep last 20)
      this.dialogHistory.push(record);
      if (this.dialogHistory.length > 20) {
        this.dialogHistory.shift();
      }

      // Log for debugging
      const logMsg = `[dialog-auto] ${record.type}: "${record.message.substring(0, 100)}" → ${record.action}`;
      process.stderr.write(`[tronlink-mcp] ${logMsg}\n`);
    });
  }

  /**
   * Let the active page write to the clipboard while `use` runs. TronLink's
   * pages need nothing (its manifest allows it); a web page is allowed only
   * for its own site, only for writing.
   */
  async withClipboardWrite<T>(use: () => Promise<T>): Promise<T> {
    const context = this.context;
    const url = this.getPage().url();
    if (!context || !/^https?:/.test(url)) return use();
    await context.grantPermissions(['clipboard-write'], { origin: new URL(url).origin });
    try {
      return await use();
    } finally {
      await context.clearPermissions().catch(() => {});
    }
  }

  /**
   * Read the clipboard from a blank page at an address of the server's own,
   * the only one allowed to: granting it to a TronLink page would allow every
   * page of the browser (Chromium takes no extension as a site to grant to).
   */
  async readClipboard(): Promise<string> {
    const context = this.getContext();
    const active = this.getPage();
    const reader = await context.newPage();
    this.clipboardReaders.add(reader);
    try {
      await reader.route(`${CLIPBOARD_READER_ORIGIN}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>clipboard</title>' }));
      await reader.goto(`${CLIPBOARD_READER_ORIGIN}/`);
      await context.grantPermissions(['clipboard-read'], { origin: CLIPBOARD_READER_ORIGIN });
      await reader.bringToFront(); // reading needs the page in front
      return await reader.evaluate(() => navigator.clipboard.readText());
    } finally {
      await context.clearPermissions().catch(() => {});
      await reader.close().catch(() => {});
      this.clipboardReaders.delete(reader);
      if (!active.isClosed()) await active.bringToFront().catch(() => {});
    }
  }

  getExtensionBaseUrl(): string {
    return `chrome-extension://${this.extensionId}/popup/popup.html`;
  }

  private getTargetPage(target: string): Page {
    if (target === 'active') {
      return this.getPage();
    }

    // Not the active page instead: the caller would take it for the page it asked for
    const match = this.getTrackedPages().find((p) => p.role === target && !p.page.isClosed());
    if (!match) throw new Error(`No ${target} page is open; use target "active" for the current page.`);
    return match.page;
  }

  private detectScreenFromUrl(url: string): string {
    if (!url) return 'unknown';
    // Screens are TronLink's own pages; a web page's URL can contain any of these
    if (this.extensionId && !url.startsWith(`chrome-extension://${this.extensionId}/`)) return 'unknown';
    if (url.includes('#/home')) return 'home';
    if (url.includes('#/guide')) return 'guide';
    if (url.includes('#/login')) return 'login';
    // Before settings: node management is one of its pages
    if (url.includes('/node_management')) return 'node_management';
    if (url.includes('#/settings')) return 'settings';
    if (url.includes('#/transfer')) return 'send';
    if (url.includes('#/receive')) return 'receive';
    if (url.includes('#/sign')) return 'sign';
    if (url.includes('#/broadcast')) return 'broadcast';
    if (url.includes('#/assets_management')) return 'assets';
    if (url.includes('#/address_book')) return 'address_book';
    if (url.includes('#/dapp_list')) return 'dapp_list';
    if (url.includes('#/create_wallet')) return 'create_wallet';
    if (url.includes('#/import_wallet')) return 'import_wallet';
    if (url.includes('#/user_agreement')) return 'user_agreement';
    if (url.includes('#/backup')) return 'backup';
    if (url.includes('secondary_popup')) return 'notification';
    if (url.includes('popup.html')) return 'home';
    return 'unknown';
  }
}
