import type { FlowRecipe } from '@tronlink/tronlink-mcp-core';

// TronLink's class names are hashes in a release build, and
// "…<File>-m__<name>" in a development build: both are looked for.
const NETWORK_BADGE = 'div:is(.sRlc9DB6WxWEc__c2Yag, [class*="NetworkBadge-m__networkBadge"])';

/** Click the chain's logo in the home page's header: it opens the network list (#/switch_network). */
const openNetworkList = [
  {
    tool: 'wait_for',
    // The home page draws its header a moment after it shows. Waited for
    // here, not in the script below: a wait the client cancels stops, and a
    // script left looking for the logo would click it later
    input: { selector: NETWORK_BADGE, state: 'attached', timeout: 10000 },
    description: 'Wait for the network selector icon in the header bar',
  },
  {
    tool: 'evaluate',
    input: {
      // Clicked at once or not at all
      script:
        `(() => { const el = document.querySelector('${NETWORK_BADGE}'); ` +
        "if (!el) throw new Error('network selector not found'); el.click(); return 'clicked network selector'; })()",
    },
    description: 'Click network selector icon in the header bar',
  },
];

/** The list's entry for the network in use (TronLink's networkItem with netActive). */
const NETWORK_IN_USE = 'div:is(.nhOgUeSR30PLPSHcRrIJ, [class*="SwitchNetworkPage-m__networkItem"]):is(.awqP0xNoncPEIDytXxZP, [class*="SwitchNetworkPage-m__netActive"])';

/**
 * Flow recipe: Switch TronLink to a different TRON network.
 *
 * Uses the network selector dropdown on the home page header.
 * To see test networks (Nile, Shasta), "Show Test Networks" must be enabled
 * in Settings → Networks first.
 *
 * Tested on TronLink v4.7.5.
 */
export const switchNetworkFlow: FlowRecipe = {
  id: 'switch_network',
  name: 'Switch Network',
  description:
    'Switch TronLink to a different TRON network. Opens the network selector from the home page ' +
    'and selects the target network. For test networks (Nile/Shasta), enable "Show Test Networks" ' +
    'in Settings → Networks first.',
  context: 'both',
  preconditions: [
    'Wallet is unlocked and imported',
    'For test networks: "Show Test Networks" is enabled in Settings → Networks',
  ],
  params: [
    {
      name: 'networkName',
      description:
        'Target network display name. Common values: "TRON Mainnet (TronGrid)", "TRON Nile Testnet", "TRON Shasta Testnet"',
      required: true,
      example: 'TRON Nile Testnet',
    },
  ],
  steps: [
    {
      tool: 'navigate',
      input: { target: 'home' },
      description: 'Navigate to home page',
    },
    ...openNetworkList,
    {
      tool: 'wait_for',
      input: { selector: 'text="{{networkName}}"', state: 'visible', timeout: 10000 },
      description: 'Wait for the network list (#/switch_network, loaded on first use) to show the network',
    },
    {
      tool: 'click',
      // A text selector, not a script: the name is not run as code
      input: { selector: 'text="{{networkName}}"' },
      description: 'Select the target network',
    },
    {
      tool: 'evaluate',
      input: {
        // TronLink goes back to the home page once it has switched; it stays
        // on the list if the switch failed, and asks for the password if the
        // wallet locked meanwhile
        script:
          'new Promise((resolve, reject) => { const started = Date.now(); const look = () => { ' +
          "if (location.hash.startsWith('#/home')) return resolve('switched'); " +
          "if (Date.now() - started > 10000) return reject(new Error('TronLink did not switch the network: it shows ' + location.hash + ' (the network list, if the switch failed; the login page, if the wallet locked). Do not go on as if it had')); " +
          'setTimeout(look, 200); }; look(); })',
      },
      description: 'Wait for TronLink to go back to the home page, as it does once it has switched',
    },
    // The home page also comes back without a switch (its "back" arrow), and
    // shows only the chain's logo: the list, opened again, marks the network in use
    ...openNetworkList,
    {
      tool: 'evaluate',
      input: {
        script:
          'new Promise((resolve, reject) => { const started = Date.now(); const look = () => { ' +
          `const active = document.querySelector('${NETWORK_IN_USE}'); ` +
          "if (active) return resolve('TronLink is on ' + active.textContent.trim()); " +
          "if (Date.now() - started > 10000) return reject(new Error('The network list did not show which network TronLink is on: do not go on as if it had switched')); " +
          'setTimeout(look, 200); }; look(); })',
      },
      description: 'Wait for the network list to show the network in use',
    },
    {
      tool: 'wait_for',
      // A text selector, not a script: the name is not run as code
      input: { selector: `${NETWORK_IN_USE} >> text="{{networkName}}"`, state: 'visible', timeout: 2000 },
      description: 'Check that the network in use is the one asked for. If this step fails, TronLink did not switch: do not go on as if it had',
    },
    {
      tool: 'navigate',
      input: { target: 'home' },
      description: 'Go back to the home page',
    },
  ],
  tags: ['network', 'settings', 'switch', 'nile', 'shasta', 'mainnet'],
};

/**
 * Flow recipe: Enable test networks visibility.
 *
 * Required before switching to Nile or Shasta test networks.
 */
export const enableTestNetworksFlow: FlowRecipe = {
  id: 'enable_test_networks',
  name: 'Enable Test Networks',
  description:
    'Enable "Show Test Networks" toggle in Settings → Networks to make Nile/Shasta test networks visible.',
  context: 'both',
  preconditions: ['Wallet is unlocked and imported'],
  params: [],
  steps: [
    {
      tool: 'navigate',
      input: { target: 'settings' },
      description: 'Navigate to settings page',
    },
    {
      tool: 'wait_for',
      // The settings page loads on first use. Waited for here, as below
      input: { selector: 'text="Networks"', state: 'attached', timeout: 10000 },
      description: 'Wait for the "Networks" option',
    },
    {
      tool: 'evaluate',
      input: {
        // Clicked at once or not at all
        script:
          "(() => { const el = Array.from(document.querySelectorAll('*')).find(e => e.textContent.trim() === 'Networks' && e.children.length === 0); " +
          "if (!el) throw new Error('Networks option not found'); el.click(); return 'clicked'; })()",
      },
      description: 'Click "Networks" option',
    },
    {
      tool: 'wait_for',
      // Waited for here, not in the script below: a wait the client cancels
      // stops, and a script left looking for the switch would click it later
      input: { selector: 'text="Show Test Networks"', state: 'visible', timeout: 10000 },
      description: 'Wait for the list of networks to show',
    },
    {
      tool: 'evaluate',
      input: {
        // Clicked at once or not at all; the switch turns on through TronLink's background, a moment after the click
        script:
          '(async () => { const find = () => { ' +
          "const el = Array.from(document.querySelectorAll('*')).find(e => e.textContent.trim() === 'Show Test Networks' && e.children.length === 0); " +
          "return el && el.parentElement.querySelector('[class*=\"switch\"], [class*=\"toggle\"], [role=\"switch\"], button'); }; " +
          "const isOn = () => { const sw = find(); return !!sw && (sw.getAttribute('aria-checked') === 'true' || /checked/.test(String(sw.className))); }; " +
          "if (!find()) throw new Error('The Show Test Networks switch was not found'); " +
          "if (isOn()) return 'already on: left as it is'; " +
          'find().click(); ' +
          'return new Promise((resolve, reject) => { const started = Date.now(); const look = () => { ' +
          "if (isOn()) return resolve('turned on'); " +
          "if (Date.now() - started > 10000) return reject(new Error('The Show Test Networks switch did not turn on')); " +
          'setTimeout(look, 200); }; look(); }); })()',
      },
      description: 'Turn the "Show Test Networks" switch on, unless it already is (a click would turn it off), and check it is on',
    },
  ],
  tags: ['network', 'settings', 'testnet', 'nile', 'shasta'],
};
