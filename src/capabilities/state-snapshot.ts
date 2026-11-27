import type { Page } from 'playwright';
import type {
  StateSnapshotCapability,
  StateOptions,
  StateSnapshot,
} from '@tronlink/tronlink-mcp-core';

/**
 * The screens TronLink shows without a wallet or while it is locked (its
 * routes outside the one that requires an unlocked wallet): being on one of
 * them does not tell that the wallet is unlocked — creating, importing or
 * adding a watch-only wallet is open to a browser with no wallet at all.
 */
const OPEN_SCREENS = ['/login', '/guide', '/user_agreement', '/create_wallet', '/create_success', '/import_wallet', '/import_confirm',
  '/import_address', '/import_path', '/import_watch_address', '/ledger_address', '/ledger_confirm', '/ledger_path'];
/** The entry of the network in use in TronLink's list of networks, and the badge of its home screen (see flows/switch-network.ts). */
const NETWORK_IN_USE = '.awqP0xNoncPEIDytXxZP, [class*="netActive"]';
const NETWORK_BADGE = '.sRlc9DB6WxWEc__c2Yag, [class*="networkBadge"]';
/** The screen of a wallet address: the part after "#", without its query. */
const screenOf = (url: string) => (url.split('#')[1] ?? '').split('?')[0];

/**
 * State snapshot capability for TronLink extension.
 * Detects the current screen and extracts wallet state from the UI.
 */
export class TronLinkStateSnapshotCapability implements StateSnapshotCapability {
  async getState(page: Page, _options?: StateOptions): Promise<StateSnapshot> {
    const url = page.url();
    const currentScreen = await this.detectCurrentScreen(page);

    const snapshot: StateSnapshot = {
      currentScreen,
      currentUrl: url,
      isUnlocked: false,
    };

    // The wallet's state is read from the wallet's own page — the active one,
    // or another one that is open. A web page's text (an address, "999 TRX",
    // a network name) says nothing about the wallet.
    // (TronLink's main page: its other pages — the confirmation popup, the Ledger import — are open without a wallet too)
    const isWalletPage = (p: Page) => !p.isClosed() && p.url().startsWith('chrome-extension://') && p.url().includes('/popup/popup.html');
    const walletPage = isWalletPage(page) ? page : page.context().pages().find(isWalletPage);
    if (!walletPage) return snapshot;
    // Unlocked: on a screen TronLink shows only with an unlocked wallet (it
    // sends any of those on to its guide or login otherwise). Before a wallet
    // exists there is no password field either: that is not "unlocked"
    const screen = screenOf(walletPage.url());
    const hasWallet = !OPEN_SCREENS.some((open) => screen === open || screen.startsWith(`${open}/`));
    // The account's own address and balance are read where TronLink shows
    // them as such, its home screen: elsewhere an address is a contact's or
    // a recipient's, and an amount of TRX the one being sent
    const onHome = screen === '/home' || screen === '' || screen === '/';

    try {
      const state = await walletPage.evaluate(({ netActive, networkBadge }) => {
        const root = document.getElementById('root');
        // Drawn: TronLink draws nothing until it knows whether the wallet is
        // locked, and then sends a locked one on to its login screen
        const isLoaded = !!(root && root.children.length > 0 && (root.innerText ?? '').trim() !== '');

        // Try to extract address
        let address = '';
        const addrElements = document.querySelectorAll(
          '[class*="address"], [class*="account"], [class*="addr"]',
        );
        for (const el of addrElements) {
          const text = el.textContent || '';
          const match = text.match(/T[A-Za-z1-9]{33}/);
          if (match) {
            address = match[0];
            break;
          }
        }

        // Try to extract balance
        let balance = '';
        const balanceElements = document.querySelectorAll(
          '[class*="balance"], [class*="amount"], [class*="trx"]',
        );
        for (const el of balanceElements) {
          const text = el.textContent || '';
          const match = text.match(/([\d,.]+)\s*TRX/i);
          if (match) {
            balance = match[1].replace(/,/g, '');
            break;
          }
        }

        // Try to extract network name
        let network = '';
        // The selected one only: the row marked active in the list of
        // networks, or the badge of the home screen. Any other element named
        // after networks is a list of them all, or another wallet's
        // (class names are hashes in a release build, "…-m__<name>" in a development one)
        const selected = document.querySelector('[class*="netActive"] [class*="netName"]') ??
          document.querySelector(netActive) ?? document.querySelector(networkBadge);
        network = (selected?.textContent || '').trim();

        return {
          isLoaded,
          address,
          balance,
          network,
        };
      }, { netActive: NETWORK_IN_USE, networkBadge: NETWORK_BADGE });

      // (not "no password field": changing the password, or exporting a key,
      // asks for it on a screen only an unlocked wallet shows)
      // (nor on a page told as the login screen by what it shows, its address naming no screen)
      const walletScreen = walletPage === page ? currentScreen : await this.detectCurrentScreen(walletPage);
      snapshot.isUnlocked = hasWallet && state.isLoaded && walletScreen !== 'login';
      if (snapshot.isUnlocked && onHome && state.address) snapshot.accountAddress = state.address;
      if (snapshot.isUnlocked && onHome && state.balance) snapshot.balanceTrx = state.balance;
      if (state.network) snapshot.networkName = state.network;
    } catch {
      // Page not accessible
    }

    return snapshot;
  }

  async detectCurrentScreen(page: Page): Promise<string> {
    const url = page.url();

    // Screens are TronLink's own pages; a web page's URL (or its password field)
    // must not be reported as the wallet's sign or login screen. Only TronLink
    // is loaded into the browser, so any extension page is TronLink's.
    if (!url.startsWith('chrome-extension://')) return 'unknown';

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
    if (url.includes('#/export_account')) return 'export_account';
    if (url.includes('secondary_popup')) return 'notification';

    // Fallback, for an address without a screen in it: check for common UI
    // patterns. (A screen of an unlocked wallet that asks for its password —
    // to export a key, to confirm a setting — is no login screen)
    if (screenOf(url) !== '') return 'unknown';
    try {
      const hasPasswordInput = await page
        .locator('input[type="password"]')
        .first()
        .isVisible({ timeout: 1000 })
        .catch(() => false);

      if (hasPasswordInput) return 'login';
    } catch {
      // Ignore
    }

    return 'unknown';
  }
}
