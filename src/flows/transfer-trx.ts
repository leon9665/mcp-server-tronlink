import type { FlowRecipe } from '@tronlink/tronlink-mcp-core';

/**
 * After "Sign": TronLink shows "Transaction has been broadcast" once it has.
 * If it does not, the transfer may have gone out all the same (or TronLink may
 * be asking something, a risky recipient, a fee to accept): the error says so,
 * not only a timeout.
 */
const waitForBroadcast = {
  tool: 'evaluate',
  input: {
    script:
      'new Promise((resolve, reject) => { const started = Date.now(); const look = () => { ' +
      "if ((document.body.innerText || '').includes('Transaction has been broadcast')) return resolve('broadcast'); " +
      "if (Date.now() - started > 30000) return reject(new Error('Signed, but TronLink did not show \"Transaction has been broadcast\" within 30s: " +
      'the transfer may have been sent, or TronLink may be asking something (a risky recipient, a fee to accept). ' +
      "Look at the screen, and look the transfer up (tl_chain_get_history) before sending again')); " +
      'setTimeout(look, 300); }; look(); })',
    timeout: 40000,
  },
  description: 'Wait for "Transaction has been broadcast". If it does not show, the transfer may still have been sent: look it up before sending again',
};

/**
 * A script that waits for something to click goes on waiting in the page
 * after its client cancelled the call, and would click it later: the server
 * gives each such script a name of its own (__TLMCP_CALL__, see tl_evaluate
 * in index.ts) and lists in the page those whose call was cancelled
 * (window.__tlmcpCancelled): a script stops looking once its own is listed.
 */
export const CALL_NAME = '__TLMCP_CALL__';
const CANCELS = `const call = '${CALL_NAME}';`;
const STOP_IF_CANCELLED = "if ((window.__tlmcpCancelled || []).includes(call)) return reject(new Error('Cancelled by the client: nothing was selected or sent'));";

/**
 * A TronLink button that takes clicks: its Button has the class is-valid (it
 * has no disabled attribute; not valid, it ignores clicks). The button's own
 * class is a hash in a release build, and "…Button-m__customButton" in a
 * development build.
 */
const BUTTON = 'button.is-valid:is(.B1a7cASr1kJ_GaXOoFFL, [class*="Button-m__customButton"])';

/** The transfer form's fields. tl_type notes on these two what it typed (see below). */
export const RECIPIENT_FIELD = 'textarea[placeholder="Paste or enter the account address"]';
export const AMOUNT_FIELD = 'input[placeholder="0"]';

/** The amount as TronLink takes it: it drops commas ("1,5" would be 15) and refuses more decimals than the token has. */
const AMOUNT_FORMAT = 'digits with an optional decimal point, e.g. 1.5 — no thousands separators';

// What was asked for is kept in the page (window.__tlmcpTransfer: TronLink's
// transfer screens are one document) for the check before signing: the
// confirm page must show that very transfer. It is taken from what tl_type
// noted on the form's two fields as it typed (__tlmcpTyped: the text of the
// request) — not read from the field, which the page may have changed since;
// and never pasted into a script. The note is taken off the field as it is
// read, and each transfer starts by dropping the record of the one before:
// with nothing noted for this one, there is no transfer to sign.

/** After the recipient is typed: a new record, so that nothing of an earlier transfer is taken for this one's. */
const recordRecipient = {
  tool: 'evaluate',
  input: {
    script:
      'delete window.__tlmcpTransfer; ' +
      `const fields = Array.from(document.querySelectorAll('${RECIPIENT_FIELD}')); const to = (fields.find(f => f.__tlmcpTyped)?.__tlmcpTyped || '').trim(); fields.forEach(f => delete f.__tlmcpTyped); ` +
      "if (!to) { throw new Error('No recipient was typed into the form (or the page drew the field anew since): nothing was sent'); } " +
      "window.__tlmcpTransfer = { to }; 'recipient ' + to",
  },
  description: 'Note the recipient typed, for the check before signing (the record of an earlier transfer is dropped)',
};

const recordAmount = {
  tool: 'evaluate',
  input: {
    script:
      `const fields = Array.from(document.querySelectorAll('${AMOUNT_FIELD}')); const amount = (fields.find(f => f.__tlmcpTyped)?.__tlmcpTyped || '').trim(); fields.forEach(f => delete f.__tlmcpTyped); ` +
      'const transfer = window.__tlmcpTransfer; ' +
      "if (!transfer || !amount) { delete window.__tlmcpTransfer; throw new Error('No amount was typed into the form (or the page drew the field anew since), or the recipient was not noted: nothing was sent'); } " +
      "transfer.amount = amount; 'amount ' + amount",
  },
  description: 'Note the amount typed, for the check before signing',
};

/** "Sign", once TronLink has made it valid — and, for the click, once the check below has passed it. */
const SIGN = BUTTON;
const CHECKED = 'data-tlmcp-checked';

/**
 * Before "Sign": the confirm page must show the transfer entered — its
 * amount, its recipient, and its asset. TronLink's confirm page shows
 * "<amount> <symbol>" (#tokenDetail; thousands separated by commas, zeros at
 * the end dropped), the recipient under "To", and under the addresses a
 * token's "Contract Called" (TRC20) or "Token ID" (TRC10) — neither for TRX.
 * Two tokens may share a symbol, also TRX's: the contract tells them apart.
 *
 * The check passes "Sign" on to the click by marking the button: the click
 * step takes the marked button only. A check that failed, or was skipped (a
 * batch told to go on after errors), leaves no button to click.
 */
const confirmCheck = (asset: 'TRX' | 'token') => ({
  tool: 'evaluate',
  input: {
    script:
      `document.querySelectorAll('[${CHECKED}]').forEach(b => b.removeAttribute('${CHECKED}')); ` +
      'const transfer = window.__tlmcpTransfer || {}; const wrong = []; ' +
      "const shown = (document.querySelector('#tokenDetail p')?.innerText || '').trim(); " +
      'const parts = /^([\\d,]+(?:\\.\\d+)?)\\s+(.+)$/s.exec(shown) || []; ' +
      "const plain = v => { v = String(v ?? '').replace(/,/g, ''); if (v.startsWith('.')) v = '0' + v; v = v.replace(/^0+(?=\\d)/, ''); " +
      "return v.includes('.') ? v.replace(/0+$/, '').replace(/\\.$/, '') : v; }; " +
      "if (!transfer.amount || !parts[1] || plain(parts[1]) !== plain(transfer.amount)) wrong.push('the amount entered is ' + (transfer.amount || 'not known')); " +
      "const toLabel = Array.from(document.querySelectorAll('h3')).find(h => h.textContent.trim() === 'To'); " +
      "const to = (toLabel?.nextElementSibling?.textContent || '').trim(); " +
      "if (!transfer.to || to !== transfer.to) wrong.push('the recipient entered is ' + (transfer.to || 'not known') + ', the one shown ' + (to || 'none')); " +
      "const label = Array.from(document.querySelectorAll('p')).find(p => ['Contract Called', 'Token ID'].includes(p.textContent.trim())); " +
      (asset === 'TRX'
        ? "if (parts[2] !== 'TRX' || label) wrong.push('it is not a TRX transfer' + (label ? ' (it shows a ' + label.textContent.trim() + ': a token)' : '')); "
        : "const called = label && label.textContent.trim() === 'Contract Called' && " +
          "Array.from(label.parentElement.querySelectorAll('*')).find(e => e.children.length === 0 && /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(e.textContent.trim()))?.textContent.trim(); " +
          'const token = transfer.token; ' +
          "if (!token || parts[2] !== token.symbol || called !== token.contract) wrong.push('the token selected is ' + " +
          "(token ? token.symbol + ' (' + token.contract + ')' : 'none') + ', the contract shown ' + (called || 'none')); ") +
      "if (wrong.length) { throw new Error('The confirm page shows \"' + shown + '\", not the transfer entered: ' + wrong.join('; ') + '. Nothing was signed — press Reject'); } " +
      `const sign = Array.from(document.querySelectorAll('${SIGN}')).find(b => b.textContent.trim() === 'Sign'); ` +
      "if (!sign) { throw new Error('The confirm page shows the transfer entered, but \"Sign\" is not ready: nothing was signed'); } " +
      `sign.setAttribute('${CHECKED}', ''); ` +
      "'shows the transfer entered: ' + shown + ' to ' + to",
  },
  description: `Check that the confirm page shows the transfer entered (amount, recipient, ${asset === 'TRX' ? 'TRX and no token' : 'the token selected, by symbol and contract'}) before signing`,
});

/** The click on "Sign": only the button the check has passed (see confirmCheck). */
const signChecked = {
  tool: 'click',
  input: { selector: `${SIGN}[${CHECKED}]:has-text("Sign")`, timeout: 5000 },
  description: 'Click "Sign" to sign & broadcast — the button the check before it has passed; without that check, there is none to click',
};

/**
 * Flow recipe: Transfer TRX to a recipient address.
 *
 * Navigates through the multi-step send flow:
 *   step 1 → enter recipient address
 *   step 2 → enter amount & send
 *   confirm → sign transaction
 *   broadcast → verify success
 *
 * Tested on TronLink v4.7.5 (Nile Testnet).
 */
export const transferTrxFlow: FlowRecipe = {
  id: 'transfer_trx',
  name: 'Transfer TRX',
  description:
    'Send TRX to a recipient address. Goes through: enter address → enter amount → confirm → sign → verify broadcast.',
  context: 'both',
  preconditions: [
    'Wallet is unlocked with sufficient TRX balance',
    'TronLink shows English (the automated browser starts in English; the steps find fields by their English text)',
    'Recipient is a valid TRON address (T-prefix, 34 chars)',
    'Wallet has enough bandwidth or TRX for transaction fee',
  ],
  params: [
    {
      name: 'recipientAddress',
      description: 'TRON address to send TRX to (T-prefix, 34 characters)',
      required: true,
      example: 'TKvSbBGaHUy8npTTSr2R9GQLLXEeGZ5y54',
    },
    {
      name: 'amount',
      description: `Amount of TRX to send: ${AMOUNT_FORMAT}`,
      required: true,
      example: '2',
    },
  ],
  steps: [
    {
      tool: 'navigate',
      input: { target: 'send' },
      description: 'Navigate to send page (step 1/2)',
    },
    {
      tool: 'type',
      input: {
        selector: RECIPIENT_FIELD,
        text: '{{recipientAddress}}',
      },
      description: 'Enter recipient address',
    },
    recordRecipient,
    {
      tool: 'click',
      // Not a disabled button while the address is checked: it shows is-invalid and ignores clicks
      input: { selector: BUTTON },
      description: 'Click "Next" once TronLink has checked the address (the button then has .is-valid)',
    },
    {
      tool: 'wait_for',
      input: {
        selector: AMOUNT_FIELD,
        state: 'visible',
        timeout: 5000,
      },
      description: 'Wait for step 2 amount input to appear',
    },
    {
      tool: 'type',
      input: { selector: AMOUNT_FIELD, text: '{{amount}}' },
      description: 'Enter TRX amount',
    },
    recordAmount,
    {
      tool: 'click',
      input: {
        selector: BUTTON,
        force: true,
      },
      description:
        'Click "Send" button (has .is-valid class when form is valid)',
    },
    {
      tool: 'wait_for',
      input: {
        selector: `${SIGN}:has-text("Sign")`,
        state: 'visible',
        timeout: 15000,
      },
      description:
        'Wait for the confirm page, until TronLink has worked out the fee and checked the recipient (till then "Sign" ignores clicks). If it times out, nothing was signed',
    },
    // Step 2 can start on another token than TRX: TronLink brings back the
    // one of a transfer left at the confirm page (Reject, back)
    confirmCheck('TRX'),
    signChecked,
    waitForBroadcast,
  ],
  tags: ['transfer', 'trx', 'send', 'transaction'],
};

/**
 * Flow recipe: Transfer TRC20 token (e.g., USDT).
 *
 * Similar to TRX transfer but requires selecting the token first.
 */
export const transferTokenFlow: FlowRecipe = {
  id: 'transfer_token',
  name: 'Transfer TRC20 Token',
  description:
    'Send a TRC20 token (e.g., USDT) to a recipient address. Same flow as TRX transfer ' +
    'but selects a specific token on step 2.',
  context: 'both',
  preconditions: [
    'Wallet is unlocked with the token in asset list',
    'The token is listed as TRC20 (one added by hand shows as Custom and is not selected: send it with tl_chain_send)',
    'TronLink shows English (the automated browser starts in English; the steps find fields by their English text)',
    'Sufficient token balance and TRX for energy/bandwidth fees',
  ],
  params: [
    {
      name: 'recipientAddress',
      description: 'TRON address to send tokens to',
      required: true,
      example: 'TKvSbBGaHUy8npTTSr2R9GQLLXEeGZ5y54',
    },
    {
      name: 'amount',
      description: `Amount of tokens to send: ${AMOUNT_FORMAT}`,
      required: true,
      example: '10',
    },
    {
      name: 'tokenName',
      description: 'Token symbol (or full name) exactly as the wallet lists it, letter case included, e.g. "USDT", "USDD" (USDT does not select USDT.e)',
      required: true,
      example: 'USDT',
    },
  ],
  steps: [
    {
      tool: 'navigate',
      input: { target: 'send' },
      description: 'Navigate to send page',
    },
    {
      tool: 'type',
      input: {
        selector: RECIPIENT_FIELD,
        text: '{{recipientAddress}}',
      },
      description: 'Enter recipient address',
    },
    recordRecipient,
    {
      tool: 'click',
      // Not a disabled button while the address is checked: it shows is-invalid and ignores clicks
      input: { selector: BUTTON },
      description: 'Click "Next" once TronLink has checked the address (the button then has .is-valid)',
    },
    {
      tool: 'wait_for',
      input: {
        selector: AMOUNT_FIELD,
        state: 'visible',
        timeout: 5000,
      },
      description: 'Wait for step 2 amount input to appear',
    },
    {
      tool: 'evaluate',
      input: {
        // The selector shows the token's logo, then "<symbol> (<name>)" (in a
        // tooltip's wrapper, in later versions), of whichever token the form
        // holds: TRX, or the token of a transfer left at the confirm page. It
        // shows a symbol once TronLink has read its asset list
        script:
          'if (window.__tlmcpTransfer) delete window.__tlmcpTransfer.token; ' +
          `new Promise((resolve, reject) => { const started = Date.now(); ${CANCELS} const look = () => { ` +
          `${STOP_IF_CANCELLED} ` +
          "const el = Array.from(document.querySelectorAll('p')).find(p => !p.closest('#tokenSelect') && p.children.length === 2 && " +
          "p.children[0].textContent.trim() && /^\\(.*\\)$/s.test(p.children[1].textContent.trim()) && [p.previousElementSibling, p.parentElement?.previousElementSibling].some(e => e?.querySelector('img'))); " +
          "if (el) { el.click(); return resolve('opened the token list'); } " +
          "if (Date.now() - started > 10000) return reject(new Error('The token selector did not appear within 10s: nothing was selected or sent')); " +
          'setTimeout(look, 200); }; look(); })',
      },
      description: 'Open the token list: click the token selector (whichever token it shows)',
    },
    {
      tool: 'type',
      // The name goes into the list's search box, not into a script: the next step reads it from there
      input: { selector: '#tokenSelect input[placeholder="Name/Token ID/Contract Address"]', text: '{{tokenName}}' },
      description: 'Search the token list for the token',
    },
    {
      tool: 'evaluate',
      input: {
        // In the list (#tokenSelect), an entry's title is its symbol, then
        // "(<name>)", and its type tag follows (after the tooltip's wrapper
        // round the title, in later versions; a name may read "TRC20" too);
        // entries are told apart by their logo's row. The symbol and the
        // name are compared whole: TronLink wraps the part matching the
        // search apart (USDT in USDT.e). The list loads (and filters) after a
        // moment, so an absent token is only said to be absent after 10s, and
        // a found one is taken once the list has held still for 0.6s (a
        // second entry may still come). The symbol and contract address taken
        // are kept for the check before signing
        script:
          "const KEEP = ' (the form keeps the token it showed — do not continue). Send it with tl_chain_send and its contract_address'; " +
          `new Promise((resolve, reject) => { const started = Date.now(); let seen = 0, since = 0; ${CANCELS} const look = () => { try { ` +
          `${STOP_IF_CANCELLED} ` +
          "const list = document.querySelector('#tokenSelect'); const name = (list?.querySelector('input')?.value || '').trim(); " +
          "if (!name) return reject(new Error('The token list has no search text: nothing was selected or sent' + KEEP)); " +
          "const titles = list.querySelector('.ant-skeleton') ? [] : Array.from(list.querySelectorAll('span')).filter(s => s.children.length === 2 && " +
          "s.children[1].tagName === 'DIV' && /^\\(.*\\)$/s.test(s.children[1].textContent.trim())); " +
          "const named = titles.filter(s => s.children[0].textContent.trim() === name || s.children[1].textContent.trim().slice(1, -1).trim() === name); " +
          "const rows = [...new Set(named.map(e => e.closest(':has(img)') || e))]; " +
          "const tag = s => ((s.parentElement.children.length === 1 ? s.parentElement : s).nextElementSibling?.textContent || '').trim(); " +
          "const trc20 = rows.filter(row => named.some(s => row.contains(s) && tag(s) === 'TRC20')); " +
          'if (rows.length !== seen) { seen = rows.length; since = Date.now(); } ' +
          "if (!rows.length && Date.now() - started > 10000) return reject(new Error(name + ' is not in the token list (the symbol or name, exactly as listed): nothing was selected or sent' + KEEP)); " +
          'if (!rows.length || Date.now() - since < 600) return setTimeout(look, 200); ' +
          "if (trc20.length > 1) return reject(new Error('Several TRC20 entries are named ' + name + ': nothing was selected or sent' + KEEP)); " +
          "if (!trc20.length) return reject(new Error(name + ' in the token list is not a TRC20 token (TRC10, TRC721 or one added by hand): nothing was selected or sent' + KEEP)); " +
          "const title = named.find(s => trc20[0].contains(s) && tag(s) === 'TRC20'); " +
          // The entry's last line is its contract address (a name could read like one)
          "const contract = Array.from(trc20[0].querySelectorAll('*')).filter(e => e.children.length === 0 && /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(e.textContent.trim())).pop()?.textContent.trim(); " +
          "if (!contract) return reject(new Error('The ' + name + ' entry shows no contract address: nothing was selected or sent' + KEEP)); " +
          "if (!window.__tlmcpTransfer) return reject(new Error('The recipient was not noted: nothing was selected or sent' + KEEP)); " +
          "const token = window.__tlmcpTransfer.token = { symbol: title.children[0].textContent.trim(), contract }; " +
          "title.click(); resolve('selected ' + token.symbol + ' (TRC20, ' + contract + ')'); " +
          // A page not drawn as expected fails the step, rather than leaving it waiting
          "} catch (error) { reject(new Error('The token list could not be read (' + error.message + '): nothing was selected or sent' + KEEP)); } }; look(); })",
      },
      description: 'Select the TRC20 token of that symbol or name from the list, once it has loaded (refused if none or several TRC20 entries bear it)',
    },
    {
      tool: 'type',
      input: { selector: AMOUNT_FIELD, text: '{{amount}}' },
      description: 'Enter token amount',
    },
    recordAmount,
    {
      tool: 'click',
      input: {
        selector: BUTTON,
        force: true,
      },
      description:
        'Click "Send" button (has .is-valid class when form is valid)',
    },
    {
      tool: 'wait_for',
      input: {
        selector: `${SIGN}:has-text("Sign")`,
        state: 'visible',
        timeout: 15000,
      },
      description:
        'Wait for the confirm page, until TronLink has worked out the fee and checked the recipient (till then "Sign" ignores clicks). If it times out, nothing was signed',
    },
    confirmCheck('token'),
    signChecked,
    waitForBroadcast,
  ],
  tags: ['transfer', 'token', 'trc20', 'usdt', 'send', 'transaction'],
};
