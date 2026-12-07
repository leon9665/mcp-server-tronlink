# mcp-server-tronlink

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![TRON Network](https://img.shields.io/badge/Network-TRON-red)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8+-3178C6)
![MCP](https://img.shields.io/badge/MCP-1.22.0+-blue)
![TronLink](https://img.shields.io/badge/Wallet-TronLink-2B71FF)
![npm](https://img.shields.io/badge/npm-@tronlink/mcp--server--tronlink-CB3837)

TronLink MCP Server — a production-ready MCP server that enables AI agents (Claude, GPT, etc.) to interact with the TRON blockchain through natural language.

Built on `@tronlink/tronlink-mcp-core`, it provides two operation modes:

- **Playwright Mode** — browser automation to control the TronLink Chrome extension UI (navigate, click, type, screenshot, etc.)
- **Direct API Mode** — on-chain operations via TronGrid API and multi-signature management. Queries need nothing but a node URL; transactions are signed by **your own TronLink browser wallet**, one confirmation at a time

The server never holds a private key, mnemonic, or wallet password. See [How Signing Works](#how-signing-works).

---

## Architecture

```
┌──────────────────────────────────────────────┐
│   AI Agent (Claude Desktop / Claude Code)    │
└──────────────────┬───────────────────────────┘
                   │ MCP Protocol (stdio)
┌──────────────────▼───────────────────────────┐
│  @tronlink/mcp-server-tronlink               │
│                                              │
│  ┌── Playwright Mode ─────────────────────┐  │
│  │  TronLinkSessionManager                │  │
│  │  ├── Browser launch & extension load   │  │
│  │  ├── Extension ID auto-detection       │  │
│  │  ├── Multi-tab tracking & role classify │  │
│  │  ├── State extraction (DOM analysis)   │  │
│  │  │   ├── TRON address (T-prefix, 34ch) │  │
│  │  │   ├── TRX balance                   │  │
│  │  │   ├── Network (Mainnet/Nile/Shasta) │  │
│  │  │   └── Screen detection (15 screens) │  │
│  │  └── Confirmation popup handling       │  │
│  └────────────────────────────────────────┘  │
│                                              │
│  ┌── Direct API Mode ─────────────────────┐  │
│  │  TronLinkOnChainCapability (13 tools)  │  │
│  │  ├── TRX/TRC20 transfer, swap, stake  │  │
│  │  ├── Account & resource queries       │  │
│  │  └── Multi-sig setup & create         │  │
│  │                                        │  │
│  │  TronLinkMultiSigCapability (5 tools)  │  │
│  │  ├── Permission queries               │  │
│  │  ├── Transaction submit & list        │  │
│  │  └── WebSocket real-time monitoring   │  │
│  │                                        │  │
│  │  TronLinkWallet (1 tool)               │  │
│  │  └── Signing via tronlink-signer (*)  │  │
│  └────────────────────────────────────────┘  │
│                    │ (uses)                   │
│  ┌─────────────────▼──────────────────────┐  │
│  │  @tronlink/tronlink-mcp-core               │  │
│  │  ├── MCP Server (stdio transport)      │  │
│  │  ├── tl_* tool handlers                │  │
│  │  ├── Knowledge Store                   │  │
│  │  └── Discovery Utils                   │  │
│  └────────────────────────────────────────┘  │
└──────────────────┬───────────────────────────┘
                   │ Playwright (Chromium)     ← only for Playwright mode
┌──────────────────▼───────────────────────────┐
│  Chrome Browser                              │
│  ├── TronLink Extension (MV3)                │
│  │   ├── popup.html#/home                    │
│  │   ├── popup.html#/login                   │
│  │   ├── popup.html#/settings                │
│  │   ├── popup.html#/transfer                │
│  │   └── secondary_popup.html (confirmations)│
│  └── DApp Pages                              │
└──────────────────────────────────────────────┘
```

(\*) Transactions are signed in the TronLink wallet of **your default browser**, through a local approval page on `127.0.0.1`. That is a different browser from the Playwright-driven Chromium shown above.

---

## Quick Start

### Zero-Config Mode (Fastest)

Just configure `TL_TRONGRID_URL` (https; plain http only for a node on this machine or a private network). Signing is done by your TronLink browser wallet — there is no wallet to create and no key or password to configure:

```json
{
  "mcpServers": {
    "tronlink": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": ".",
      "env": {
        "TL_TRONGRID_URL": "https://nile.trongrid.io"
      }
    }
  }
}
```

The first time a tool needs your address or a signature, a local approval page (`http://127.0.0.1:3386`) opens in your default browser. Connect TronLink there, and confirm each transaction when asked.

**Before you start**

- Install the TronLink extension in your **default browser** and unlock it.
- Select the account you want to use, and the network that matches `TL_TRONGRID_URL`.
- Be at the computer: every transaction waits for your confirmation.

### How Signing Works

```
tool call ──► server builds the transaction ──► approval page ──► you confirm in TronLink
                                                                        │
            result ◄── server broadcasts it via TL_TRONGRID_URL ◄── signature
```

| Topic | Behaviour |
|-------|-----------|
| **Keys** | Stay in TronLink. The server only receives signatures. |
| **Connecting** | `tl_wallet_connect` (or the first tool that needs your address) opens the approval page. If TronLink does not answer within 60 seconds the call fails and tells you what to check. |
| **Confirming** | Every transaction is shown on the approval page and must be confirmed in TronLink within 5 minutes (`TL_CONFIRM_TIMEOUT` shortens this). After that the request is withdrawn — nothing is signed. Transactions are built to stay valid for the whole window. |
| **Account** | The signing account is whichever account is selected in TronLink. Switch it in TronLink and the next call sees the new one — a call that prepares a transaction is then refused once, naming both accounts (see *Which account* under Security); if the approval page was closed, the account is read again on the next call. A transaction built for one account is never sent to another for signing. |
| **Network** | TronLink is switched to the network the server is configured for (see `TL_NETWORK`). Before the first signature, the server asks `TL_TRONGRID_URL` which chain it serves and refuses to sign if that is a different network, so TronLink can never show "Nile" for a mainnet transaction. |
| **Read-only calls** | Queries that are given an address (`tl_chain_get_account`, `tl_chain_get_tokens`, `tl_chain_get_history`, `tl_chain_get_staking`, `tl_chain_get_tx`) never open the wallet. |
| **Cancelled calls** | When the MCP client cancels a call (most clients do so when their own timeout runs out), the pending confirmation is withdrawn from the approval page, so it cannot be approved later by accident. A client that stops waiting without cancelling leaves it there until the confirmation window ends. |
| **Contract calls** | For TRC20 transfers, swaps and token approvals, the server waits up to about 30 seconds for the execution result. A call that reverts or runs out of energy is reported as a failure (with the reason and the fee charged), not as success; if no result arrives in time, the result says so (`status: "pending"`) and gives the txID to check. A token can also take a call and change nothing without failing it, so a TRC20 transfer is reported as sent only if the token recorded it (its `Transfer` event), and a swap is sent only once its approval shows in the token's allowance. A token that keeps part of a transfer as a fee is reported with what its receipt records the recipient received so far — a record not complete yet shows less, so check it by txID before counting on the difference. What a contract call's reply tells (sent, or failed) comes from a block not final yet, and says so; a TRX transfer, stake or delegation is told as sent before any block holds it. One told as sent holds nothing up (a batch goes on at once): a later transaction checks it once it is final (about a minute after it landed) and, should it have failed or expired after all, is refused once with that. One told as failed is not to be sent again yet: a retry waits for its block to be final and is refused once if it went through after all. A contract call whose records still say `DEFAULT` (the value before it has run) has no outcome yet, not a failure. |
| **Unclear broadcasts** | If the broadcast request fails, the server looks the transaction up on-chain before answering. If it still cannot tell, the error says so and includes the txID — check it before retrying, so nothing is sent twice. A lookup the node answers with an error counts as no answer, never as "not found". |
| **Multi-step operations** | A token swap may ask for two confirmations: a token approval, then the swap. The approval covers only the amount of that swap (never an unlimited allowance), so swapping a token usually asks for an approval each time. The swap is only sent once the approval is on-chain. If you reject the second, the approval stays on-chain; the error says so. If the swap then cannot be made at all (the price moved past your slippage, a price limit cannot be met — which is only known once the approval is there), the error says that the approval was confirmed, cost its fee and remains in effect. In a batch (`tl_run_steps`) that goes on after errors, once a step that prepares a transaction has failed, the later ones that would prepare one are not run: a refusal that is given once ("that transfer went through", "the account was switched") must reach you before anything is sent again. Transactions run one at a time: a second transfer, swap, stake, delegation or multisig setup started meanwhile waits until the first has its outcome, and only then checks the balance and is shown for confirmation. A TRX transfer, stake or delegation is told as sent once the node takes it, a few seconds before a block holds it: the next transaction waits for that block (up to about 30 seconds, then asks to be called again; the record of final blocks counts too, should that of the latest ones fail) before it checks the balance, so two transfers cannot both be confirmed on money that covers one. Any transaction (transfer, stake, delegation, multisig setup, swap) is refused while an earlier one still has no outcome, so a retry cannot send it twice. Once the earlier one is in a final block (about a minute after it lands), the next call is refused once more with its outcome (except a token approval: the retried swap just goes ahead); once it has expired without landing, it did not happen and the next call goes ahead. |

**MCP client timeouts**: a signing tool call can take `TL_CONFIRM_TIMEOUT` plus about 90 seconds — connecting on first use, broadcasting, and waiting for a contract call's result after you confirm — and longer if the node answers slowly. A swap that needs a token approval asks for two confirmations, so allow for the confirmation window twice. A call made while another transaction is under way waits for it first, so it takes that much longer. Set your MCP client's tool timeout to at least that, or lower `TL_CONFIRM_TIMEOUT` until it fits.
- A client that cancels while the confirmation is still pending is safe: the request is withdrawn, so it cannot be approved later. Without a cancellation the request stays on the approval page until `TL_CONFIRM_TIMEOUT` runs out — confirming it then still sends the transaction.
- A client that gives up *after* you confirmed is not: the transaction may already be broadcast, but the client only sees a timeout. If the client sends a cancellation, the server does not broadcast a transaction it has not sent yet, and refuses the next transaction once if it had. A client that gives up without cancelling gets no such protection. A cancellation that crosses the server's answer on the wire is not seen either: the call had already finished. Either way, look the transaction up (`tl_chain_get_history`) before retrying, or it may be sent twice.

**Not supported**

- **Unattended signing** — CI, headless servers, or any setup without a person and a browser. Read-only tools still work there.
- **Signing multisig transactions** — setting up permissions, creating unsigned multisig transactions, and the multisig service tools work; producing the signatures does not yet.

### Upgrading from 0.1.x

Earlier versions kept an encrypted wallet on disk through `@bankofai/agent-wallet`. That is gone:

| Removed | Replacement |
|---------|-------------|
| `AGENT_WALLET_PASSWORD`, `AGENT_WALLET_DIR` | None needed — TronLink holds the keys |
| `TL_OWNER_WALLET_ID`, `TL_COSIGNER_WALLET_ID` | Switch the account in TronLink |
| `tl_wallet_list`, `tl_wallet_create`, `tl_wallet_set_active` | `tl_wallet_connect` |
| `tl_chain_sign_multisig_tx` | Not supported yet |
| `tl_seed_contract`, `tl_seed_contracts`, `tl_get_contract_address`, `tl_list_contracts` | Not supported — there is no local chain to deploy test contracts to |
| `tl_gasfree_get_account`, `tl_gasfree_get_transactions`, `tl_gasfree_send` | Not supported yet — the GasFree API needs signed requests (and transfers a TIP-712 permit) that the server does not make yet; of `TL_GASFREE_*`, only `TL_GASFREE_BASE_URL` is read, to detect the network |
| Inputs not matching a tool's schema were passed through | Rejected with `TL_INVALID_INPUT` (for example a number where `tl_chain_send` expects the string `amount`, or a field the tool does not have) |

The server never touches `~/.agent-wallet/`. If a wallet there holds funds, move them (or import the key into TronLink yourself) and then delete that directory — it contains the wallet keys together with the password that unlocks them.

### Playwright Setup

#### 1. Build TronLink Extension (Playwright mode only)

```bash
cd /path/to/tronlink-extension-pro
npm install
npm run build
# Output: dist/
```

#### 2. Install and Build MCP Server

```bash
cd /path/to/mcp-server-tronlink
npm install
npm run build
```

#### 3. Configure MCP JSON

All configuration is injected via the `env` field in the MCP JSON. The server does **not** read `.env` files.

See the "Integration" section below. For variable reference, see `.env.example`.

---

## Two Operation Modes

### Playwright Mode — Browser Automation

Controls the TronLink Chrome extension through Playwright. Requires a built TronLink extension.

**Use when you need to:**
- Automate wallet UI interactions (navigate screens, click buttons, read state)
- Test DApp integrations (connect wallet, sign transactions via popup)
- Take screenshots of wallet/DApp state
- Run end-to-end tests against the TronLink UI

**Tools (26):** `tl_launch`, `tl_cleanup`, `tl_navigate`, `tl_click`, `tl_type`, `tl_screenshot`, `tl_get_state`, `tl_describe_screen`, `tl_accessibility_snapshot`, `tl_list_testids`, `tl_switch_to_tab`, `tl_close_tab`, `tl_wait_for`, `tl_wait_for_notification`, `tl_scroll`, `tl_keyboard`, `tl_evaluate`, `tl_clipboard`, `tl_set_context`, `tl_get_context`, `tl_run_steps`, `tl_list_flows`, and the four `tl_knowledge_*` tools

> The automated browser is a separate Chromium with its own copy of TronLink. It is **not** the wallet that signs Direct API transactions — that is the TronLink in your default browser.

### Direct API Mode — On-Chain Operations

Calls TRON blockchain APIs directly over REST. **No Playwright browser or extension build is required.** Queries run on their own; anything that moves funds is signed in your TronLink wallet (see [How Signing Works](#how-signing-works)).

**Use when you need to:**
- Query account balances, resources, and transaction history
- Send TRX or TRC20 tokens programmatically
- Stake/unstake TRX, delegate bandwidth/energy
- Execute token swaps via SunSwap V2/V3
- Manage multi-signature wallets and transactions

**Tool groups:**

| Group | Tools | Required Config |
|-------|-------|----------------|
| **On-Chain** (13) | `tl_chain_*` | `TL_TRONGRID_URL` (+ TronLink wallet for transactions) |
| **MultiSig** (5) | `tl_multisig_*` | `TL_MULTISIG_BASE_URL` + credentials |
| **Wallet** (1) | `tl_wallet_connect` | TronLink wallet |

**Both modes can run simultaneously** — configure what you need. All tools are always listed; one whose service is not configured answers with what to set.

---

## Configuration

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| **Playwright Mode** | | |
| `TRONLINK_EXTENSION_PATH` | TronLink extension build directory (containing `manifest.json`) | Auto-detected |
| `TL_MODE` | Working mode of the automated browser: `e2e` (test) or `prod` (production) | `prod` |
| `TL_HEADLESS` | Run the automated browser in headless mode: `true` / `false`. Does not affect signing, which always needs your default browser | `false` |
| `TL_SLOW_MO` | Playwright slow-motion delay in ms (for debugging) | `0` |
| **TronGrid API** | | |
| `TL_TRONGRID_URL` | TronGrid full-node API URL | — |
| `TL_TRONGRID_API_KEY` | TronGrid API Key (strongly recommended for Mainnet — without one TronGrid allows only a few requests per second; not needed for Nile/Shasta) | — |
| `TL_NETWORK` | Network TronLink signs on: `mainnet` / `nile` / `shasta`. Set it when `TL_TRONGRID_URL` doesn't reveal the network (e.g. a self-hosted node) | Detected from `TL_TRONGRID_URL` (or the other service URLs if it is unset), else `mainnet` |
| **Wallet (TronLink signer)** | | |
| `TRON_HTTP_PORT` | Port of the local approval page (auto-increments if in use) | `3386` |
| `TRON_HTTP_STRICT_PORT` | Set to `1` to fail instead of moving to the next port when `TRON_HTTP_PORT` is taken | — |
| `TL_CONFIRM_TIMEOUT` | Seconds a transaction waits for your confirmation before it is withdrawn (30–300) | `300` |
| **On-Chain** | | |
| `TL_SUNSWAP_ROUTER` | SunSwap V2 Router contract address | Official router for the network |
| `TL_SUNSWAP_V3_ROUTER` | SunSwap V3 SwapRouter contract address | Official router for the network |
| `TL_WTRX_ADDRESS` | WTRX contract address | WTRX for the network |
| `TL_SWAP_MAX_SLIPPAGE` | Highest slippage tolerance (percent) a swap may request; larger values are rejected. Between 0.01 and 50 | `5` |
| **Multi-Signature** | | |
| `TL_MULTISIG_BASE_URL` | Multi-sig service API URL | — |
| `TL_MULTISIG_SECRET_ID` | Multi-sig service Secret ID | — |
| `TL_MULTISIG_SECRET_KEY` | Multi-sig service Secret Key (HmacSHA256 signing key) | — |
| `TL_MULTISIG_CHANNEL` | Multi-sig service channel name | — |

> Configuring multisig env vars (`BASE_URL` + `SECRET_ID` + `SECRET_KEY` + `CHANNEL`) makes the `tl_multisig_*` tools usable; until all four are set they answer that the multisig service is not configured.
>
> Configuring `TL_TRONGRID_URL` enables the `tl_chain_*` on-chain tool group (13 tools).
>
>
> **Security**: see [Security Model](#security-model).

### API Key Acquisition Guide

#### TronGrid API Key (strongly recommended on Mainnet)

> Used by all `tl_chain_*` tools (balance queries, transfers, staking, swaps, etc.)

| Item | Details |
|------|---------|
| **Portal** | https://www.trongrid.io/ |
| **Cost** | Free (100,000 requests/day); paid plans available |
| **Testnet** | Nile/Shasta do **not** require an API Key |
| **Mainnet** | Works without one, but only for a few requests per second: a request turned down for it (HTTP 429, or 403 / 503 saying so) is asked again after the suspension TronGrid names (in its answer or its `Retry-After` header), twice at most, then fails; a suspension of more than 30 seconds is not sat out — the call fails at once and says how long to wait. Strongly recommended |

**Steps:**
1. Visit https://www.trongrid.io/ → click `Sign Up`
2. Register with email and verify
3. Go to Dashboard → `Create API Key`
4. Enter project name → generate key
5. Copy the API Key into `TL_TRONGRID_API_KEY`

#### SunSwap Router Addresses (DEX trading)

> `tl_chain_swap` uses the SunSwap V2 Router; `tl_chain_swap_v3` uses the SunSwap V3 SwapRouter (`exactInputSingle`). Each is quoted only from routes it can execute: V2 pools for `tl_chain_swap`, the V3 pool of the requested `fee_tier` for `tl_chain_swap_v3`. `tl_chain_swap_v3` cannot pay out TRX — the V3 router returns WTRX — so use `tl_chain_swap` to receive TRX.

| Network | V2 Router (`TL_SUNSWAP_ROUTER`) | V3 SwapRouter (`TL_SUNSWAP_V3_ROUTER`) |
|---------|---------------------|---------------------|
| **Mainnet** | `TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq` | `TQAvWQpT9H916GckwWDJNhYZvQMkuRL7PN` |
| **Nile** | `TYMjxCXfqLpMWW1QToP6hbcjpion7EE25p` | `TFkswj6rUfK3cQtFGzungCkNXxD2UCpEVD` |

Source: SunSwap official contract addresses ([V2](https://docs.sun.io/protocols/sunswap-v2/reference/contract/), [V3](https://docs.sun.io/protocols/sunswap-v3/reference/contract/)). These are the built-in defaults, so no configuration is needed; set the variables only to override them. An override is not tied to a network: it is used on whichever network `TL_TRONGRID_URL` points to, so change or remove it whenever you switch networks.

> The SunSwap Smart Router (`TCFNp…` / `TB6x…`) is **not** compatible with `TL_SUNSWAP_V3_ROUTER` — it does not implement `exactInputSingle`.

#### WTRX Contract Address

> Used for TRX ↔ Token swaps (Wrapped TRX)

| Network | WTRX Address |
|---------|-------------|
| **Mainnet** | `TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR` (default, no manual config needed) |
| **Nile** | `TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a` (default, no manual config needed) |

No configuration needed — the default matches the WTRX used by the network's SunSwap Router.

#### Multi-Signature Service Credentials

> Used by `tl_multisig_*` tools — permission queries, transaction submission, real-time monitoring

| Item | Details |
|------|---------|
| **Nile Testnet** | `https://apinile.walletadapter.org` |
| **Mainnet** | `https://api.walletadapter.org` |
| **Test Credentials** | `SECRET_ID=TEST` / `SECRET_KEY=TESTTESTTEST` / `CHANNEL=test` |

**Testnet works out of the box** with the test credentials above.

**Production**: Contact the TronLink team for official credentials.

#### Wallet Setup

Nothing to configure on the server. Install the TronLink extension in your default browser, select the account and network you want to use, and call `tl_wallet_connect` (or any on-chain tool) to connect.

#### Quick Config Reference (Nile Testnet .mcp.json)

```json
{
  "mcpServers": {
    "tronlink": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": ".",
      "env": {
        "TRONLINK_EXTENSION_PATH": "/path/to/tronlink-extension/dist",
        "TL_MODE": "prod",
        "TL_HEADLESS": "false",
        "TL_TRONGRID_URL": "https://nile.trongrid.io",
        "TL_MULTISIG_BASE_URL": "https://apinile.walletadapter.org",
        "TL_MULTISIG_SECRET_ID": "TEST",
        "TL_MULTISIG_SECRET_KEY": "TESTTESTTEST",
        "TL_MULTISIG_CHANNEL": "test"
      }
    }
  }
}
```

> Testnet TRX faucet: https://nileex.io/join/getJoinPage

#### API-Only Config (no Playwright)

If you only need direct API tools (on-chain, multisig) without browser automation, you can omit `TRONLINK_EXTENSION_PATH`:

```json
{
  "mcpServers": {
    "tronlink": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": ".",
      "env": {
        "TL_TRONGRID_URL": "https://nile.trongrid.io",
        "TL_MULTISIG_BASE_URL": "https://apinile.walletadapter.org",
        "TL_MULTISIG_SECRET_ID": "TEST",
        "TL_MULTISIG_SECRET_KEY": "TESTTESTTEST",
        "TL_MULTISIG_CHANNEL": "test"
      }
    }
  }
}
```

This configuration enables the API tools (including `tl_wallet_connect`) without an extension build. Playwright-based tools (`tl_launch`, `tl_click`, etc.) need `TRONLINK_EXTENSION_PATH`. Transactions are still confirmed in the TronLink wallet of your default browser.

### Extension Path Auto-Detection

If `TRONLINK_EXTENSION_PATH` is not set, the server searches these locations:

- a `tronlink-extension-pro/dist` (or `dist/prd`) directory next to, or one level above, the directory the server is started from
- the same next to, or one level above, the directory this server is installed in

Condition: directory contains a `manifest.json` file. A `TRONLINK_EXTENSION_PATH` that is set but does not exist is not replaced by a build found this way: `tl_launch` fails until it is corrected. The current directory's own `dist` is not searched: the server may be started from any project, and that project's build must not be loaded as TronLink.

---

## Integration

### Option 1: Project-Level `.mcp.json` (Recommended)

Create a `.mcp.json` file in the project root. Claude Code auto-detects it.

```json
{
  "mcpServers": {
    "tronlink": {
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": ".",
      "env": {
        "TRONLINK_EXTENSION_PATH": "../tronlink-extension-pro/dist",
        "TL_MODE": "prod",
        "TL_HEADLESS": "false",
        "TL_SLOW_MO": "0",
        "TL_TRONGRID_URL": "https://nile.trongrid.io",
        "TL_TRONGRID_API_KEY": "",
        "TL_MULTISIG_BASE_URL": "https://apinile.walletadapter.org",
        "TL_MULTISIG_SECRET_ID": "your-secret-id",
        "TL_MULTISIG_SECRET_KEY": "your-secret-key",
        "TL_MULTISIG_CHANNEL": "your-channel"
      }
    }
  }
}
```

> `.mcp.json` is in `.gitignore` and will not be committed.

### Option 2: Claude Desktop

Edit `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "tronlink": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server-tronlink/dist/index.js"],
      "env": {
        "TRONLINK_EXTENSION_PATH": "/absolute/path/to/tronlink-extension-pro/dist",
        "TL_TRONGRID_URL": "https://nile.trongrid.io",
        "TL_MULTISIG_BASE_URL": "https://apinile.walletadapter.org",
        "TL_MULTISIG_SECRET_ID": "your-secret-id",
        "TL_MULTISIG_SECRET_KEY": "your-secret-key",
        "TL_MULTISIG_CHANNEL": "your-channel"
      }
    }
  }
}
```

### Option 3: Claude Code Global Settings

Edit `~/.claude/settings.json` or project-level `.claude/settings.json`:

```json
{
  "mcpServers": {
    "tronlink": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server-tronlink/dist/index.js"],
      "env": {
        "TRONLINK_EXTENSION_PATH": "/absolute/path/to/tronlink-extension-pro/dist",
        "TL_TRONGRID_URL": "https://nile.trongrid.io"
      }
    }
  }
}
```

### Other MCP Clients

Any client supporting the MCP protocol (stdio transport) can connect. The server communicates via stdin/stdout and handles `tools/list` and `tools/call` requests.

---

## Usage Examples

### Example 1: Direct API — Query Account and Send TRX

```
User: What is the balance of my account, and send 10 TRX to TAbCdEf...

AI executes:
1. tl_chain_get_address()
   → { address: "TVGcWWdJn9EnJP1LHCJDQaVCEcGsapKrVF", address_hex: "41d3..." }

2. tl_chain_get_account({ address: "TVGcWWdJn9EnJP1LHCJDQaVCEcGsapKrVF" })
   → { balance_trx: "100.5", balance_sun: 100500000,
       bandwidth: { free_net_limit: 600, ... }, energy: { energy_limit: 0, ... }, ... }

3. tl_chain_send({ to: "TAbCdEf...", amount: "10" })
   ⏳ waits for you to confirm the transfer in TronLink
   → { success: true, tx_id: "abc123...", message: "Sent 10 TRX to TAbCdEf..." }
     (the node accepted it; tl_chain_get_tx shows when it is in a block)
```

> `tl_chain_send` takes TRX amounts in TRX (`"10"` = 10 TRX), but TRC10/TRC20 amounts in the token's smallest unit.

### Example 2: Direct API — Stake TRX and Delegate Energy

```
User: Stake 100 TRX for energy, then delegate energy to TAbCdEf...

AI executes:
1. tl_chain_stake({ action: "freeze", amount_trx: 100, resource: "ENERGY" })
   ⏳ confirm in TronLink
   → { success: true, tx_id: "..." }

2. tl_chain_resource({
     action: "delegate",
     resource: "ENERGY",
     amount_trx: 50,
     receiver: "TAbCdEf..."
   })
   ⏳ confirm in TronLink
   → { success: true, tx_id: "..." }
```

### Example 3: Direct API — Token Swap via SunSwap

```
User: Swap 10 TRX for USDT

AI executes:
1. tl_chain_swap_v3({
     action: "estimate",
     from_token: "TRX",
     to_token: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
     amount: "10000000"    // smallest unit: 10 TRX = 10,000,000 sun
   })
   → { expected_out: "1520000", ... }   (shown to the user, no confirmation needed)
2. tl_chain_swap_v3({
     action: "execute",
     from_token: "TRX",
     to_token: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
     amount: "10000000",
     slippage: 1           // percent; 0.01–5 by default
   })
   ⏳ confirm in TronLink
   → { success: true, tx_id: "...", expected_out: "1520000", ... }
```

> `slippage` is a percentage, taken as given (`0.015` is 0.015 %: of 1,000,000 quoted, at least 999,850 is asked for; finer than a millionth of a percent is cut down, never rounded up). Values outside 0.01–5 are rejected; raise the ceiling with `TL_SWAP_MAX_SLIPPAGE` if you need more. A V3 swap (`tl_chain_swap_v3`) runs in the one pool of its fee tier: the quote service quotes its best routes, which need not include that pool — a pool it does not quote is looked up on-chain (no estimate for it then: the error says the pool exists), and every V3 swap is simulated from your account before anything is signed: one that would fail (a `sqrt_price_limit` that cannot be met) or deliver less than accepted is not signed, and with a price limit, or without a quote of the pool, what the simulation delivers is the quote. Selling a token usually asks for a second confirmation first: an approval for the SunSwap router covering exactly the amount being sold.

### Example 4: Direct API — Multi-Signature Workflow

```
User: Check my multisig permissions and submit a transaction

AI executes:
1. tl_multisig_query_auth({ address: "TXz9dfkjui6..." })
   → { permissions: [{ owner_address: "TDqGdq76...",
       active_permissions: [{ threshold: 66, weight: 35 }] }] }

2. tl_multisig_list_tx({ address: "TXz9dfkjui6...", state: 0 })
   → { total: 3, transactions: [{ hash: "18213ab5...",
       threshold: 3, currentWeight: 2, stateText: "processing" }] }

3. tl_multisig_submit_tx({
     address: "TXz9dfkjui6...",
     function_selector: "transfer(address,uint256)",
     transaction: { raw_data: {...}, signature: ["659143f5..."] }
   })
   → { success: true, code: 0, message: "OK" }

4. tl_multisig_connect_ws({ address: "TXz9dfkjui6..." })
   → { connected: true }  // notifications cannot be read through a tool yet: poll tl_multisig_list_tx
```

> The `signature` passed to `tl_multisig_submit_tx` has to be produced elsewhere (for example in the TronLink wallet itself) — this server cannot sign multisig transactions yet.

### Example 5: Playwright — Launch Wallet and Check State

```
User: Launch TronLink and show me the wallet state

AI executes:
1. tl_launch({})
   → { sessionId: "tl-1741504523-3f9a1c", extensionId: "abc...", extensionUrl: "chrome-extension://..." }

2. tl_get_state()
   → { currentScreen: "guide", currentUrl: "chrome-extension://...#/guide", isUnlocked: false }
```

> The browser starts with a fresh profile, without a wallet: create or import one through the page tools first. `fixture`, `fixtureData` and `startChain` are not supported and a launch that passes them is refused.
>
> `tl_get_state` reports the screen and whether the wallet is unlocked — which it tells only from a screen TronLink shows to an unlocked wallet alone (on its guide, login, create, import and watch-wallet screens, open to a browser without any wallet, it says `false`; a screen that asks an unlocked wallet for its password, to change it, is not taken for a locked one). The network is the one marked as selected (in the list of networks, or the badge of the home screen) and left out elsewhere. The account's address and balance are read on the home screen only (elsewhere an address is a contact's or a recipient's, an amount the one being sent), and usually left out even there (TronLink's page does not expose them in a way the tool can read): use `tl_chain_get_address` / `tl_chain_get_account` for the account and `tl_describe_screen` for what the page shows.
>
> A script passed to `tl_evaluate` that never returns control (a busy loop) freezes its page. The call is answered shortly after its timeout, and later calls are refused with "The page is not responding" until the page answers again; `tl_cleanup` closes the browser.

### Example 6: Playwright — DApp Interaction

```
User: Open SunSwap and connect wallet

AI executes:
1. tl_launch({})
2. tl_navigate({ target: "url", url: "https://sunswap.com" })
3. tl_click({ selector: ".connect-wallet-btn" })
4. tl_wait_for_notification({ timeout: 30000 })
5. tl_switch_to_tab({ role: "notification" })
6. tl_describe_screen()
7. tl_click({ a11yRef: "e3" })        // approve connection
8. tl_switch_to_tab({ role: "dapp" })
9. tl_screenshot()
```

---

## Multi-Signature Guide

### Network Reference

| Network | TronGrid URL | Multi-Sig Service URL | API Key |
|---------|-------------|----------------------|---------|
| **Nile Testnet** | `https://nile.trongrid.io` | `https://apinile.walletadapter.org` | Not needed |
| **Shasta Testnet** | `https://api.shasta.trongrid.io` | — | Not needed |
| **Mainnet** | `https://api.trongrid.io` | `https://api.walletadapter.org` | **Required** |

> Testnet TRX faucet: https://nileex.io/join/getJoinPage

### TRON Multi-Sig Permission Model

TRON accounts have three permission levels:

| Permission | ID | Description |
|------------|-----|-------------|
| **owner** | 0 | Highest level — can modify all permissions and execute all contracts |
| **witness** | 1 | Super representative only (block production) |
| **active** | 2+ | Custom permissions — configurable allowed contract types (up to 8) |

Each permission contains:
- **threshold**: Minimum cumulative weight required to execute
- **keys**: Signer list `[{address, weight}]` (up to 5 per permission)
- **operations**: 32-byte hex bitmask defining allowed contract types (active only)

### Multi-Sig Fees

- `accountPermissionUpdate`: 100 TRX
- Each multi-sig transaction: additional 1 TRX

### Multi-Sig Complete Flow

```
1. Setup multi-sig permissions (accountPermissionUpdate)
   ├── Define owner permission (recommended: keep threshold=1 for recovery)
   └── Define active permission (e.g., threshold=2, two signers each weight=1)

2. Create multi-sig transaction (with Permission_id=2)
   └── Transaction specifies active permission

3. Collect signatures (outside this server — signing multisig transactions is not supported yet)
   ├── Signer A signs → submit to multi-sig service
   └── Signer B signs → submit to multi-sig service

4. Auto-broadcast when threshold reached
   └── Service checks currentWeight >= threshold → broadcast
```

What this server covers: step 1 (`tl_chain_setup_multisig`, confirmed in TronLink by the account owner), step 2 (`tl_chain_create_multisig_tx`), and the service side of steps 3–4 (`tl_multisig_*`).

### Built-in Multi-Sig Flow Recipes

View with `tl_list_flows`:

| Flow ID | Description |
|---------|-------------|
| `multisig_query_auth` | Query address multi-sig permissions (owner/active, thresholds, weights) |
| `multisig_list_transactions` | List multi-sig transactions (filter by status: pending/success/failed) |
| `multisig_monitor` | Connect the WebSocket + list current pending transactions (notifications cannot be read through a tool yet) |
| `multisig_stop_monitor` | Disconnect WebSocket monitoring |
| `multisig_submit_tx` | Submit signed transaction to multi-sig service (auto-broadcast on threshold) |
| `multisig_check` | Full status check: permissions → pending txs → unsigned txs |

### Security Recommendations

1. **Keep owner threshold=1**: When setting up multi-sig, keep the owner permission as single-sig (threshold=1) so you can always recover if active signers are unavailable
2. **Test on testnet first**: Thoroughly test on Nile testnet before operating on Mainnet
3. **Key safety**: Private keys stay in TronLink and every signature requires your confirmation. Always review the transaction details on the approval page before confirming
4. **Transaction expiration**: A transaction returned by `tl_chain_create_multisig_tx` can be signed and broadcast for 23 hours (`expires_at` in the result; the chain takes none older than 24) — collect all signatures before then. `tl_multisig_submit_tx` keeps it for signing until that same time at the latest, and refuses one that has expired already. An `expire_time` that has passed is refused too. The account must have the active permission named (`permission_id`, 2 by default), that permission must be allowed to sign a transfer of TRX, and the node must be of the network this server is set for: otherwise nothing is created

---

## All Available Tools

The server exposes 45 tools via MCP protocol. Tools are grouped by mode:

### Playwright Mode Tools

**Session Management**: `tl_launch` / `tl_cleanup` — a `tl_cleanup` (with `force`) sent while the browser is still starting stops the start: it answers once the browser that was opening has been closed, and the `tl_launch` fails

**State & Discovery**: `tl_get_state` / `tl_describe_screen` / `tl_list_testids` / `tl_accessibility_snapshot`

**Navigation**: `tl_navigate` / `tl_switch_to_tab` / `tl_close_tab` / `tl_wait_for_notification` — `tl_navigate` to a wallet screen succeeds only if TronLink has drawn its page and is still at that screen a second later. It fails if the page stays blank, or if TronLink sends it on: to its guide (no wallet created or imported yet), its login (locked), or another screen (as its page loads, TronLink reopens the screen it showed last — the screen is then asked for once more, unless the client has cancelled the call — and it shows its home for a screen it does not have); the error tells where the page is. A page sent on later than that is not seen by the call: the next read tells

**UI Interaction**: `tl_click` / `tl_type` / `tl_wait_for` / `tl_scroll` / `tl_keyboard` / `tl_evaluate`

`tl_click` and `tl_type` act on the element they find when the call starts, once it is ready (visible, enabled, editable), and wait for that at most `timeout` (default 10 seconds) in all. If the client cancels the call meanwhile, or the element is removed or the page navigates at all — to another screen (TronLink's screens: the address after `#`) or another page, also away and back to the same screen, which then holds a new form — nothing is clicked or typed. After a click that changes the screen, wait for the next screen (`tl_wait_for`) before typing into it. A CSS selector listing alternatives (`"#a, #b"`) takes whichever is visible first; a comma in a text selector (`text=Save, then close`) is part of the text. A click is done once it is made: it does not wait for the page it opens; a page still handling it when the time runs out is reported as "it may have taken it", not as nothing done. `tl_type` replaces the field's text in one step (with `clear: false`, it appends to it), then reads the field back — the field typed into, while the page still shows it (whatever else it shows that the selector would find); hidden, the call fails; removed (the page drew its form anew, or took the row away), the call fails too — the field the selector finds afterwards may be the same one drawn anew or another record's holding the same text, which the page does not tell, so look at it: if the page changed or refused the text (TronLink drops commas from an amount, so `1,5` would be 15; it ignores more decimals than the token has; a page writes it in capitals), the call fails. A change of the address's query alone counts as navigating too (`?order=A` to `?order=B` is another record under the same button, the same field), whenever it comes: while the call waits, as the field takes the focus, or right after the text is typed — `tl_type` then fails, saying the text may have gone into what the page shows now. (So it does on a page that notes in its address what is typed into it, `?q=…`: the text is typed, the call cannot tell it from a change of record.) The amount field of the wallet's own transfer form writes a number its own way — the whole part with thousands separators (`1000` as `1,000`), zeros in front dropped (`001.25` as `1.25`) — and counts as holding the amount typed; an amount written with a comma is refused before it is typed (TronLink drops commas: `1,5` would be 15, and `1,250` — 1250 or 1.25? — shows as typed). Any other field must hold the text as typed: one that rewrites a number (an order id made `123,456`) fails the call, which says so. When a call fails this check, the field may hold something all the same: look at it before typing again (with `clear: false` above all, which would add to it once more). Letter case counts, except in an `0x` address (written back with its checksum capitals); spaces around the text do not on TronLink's own pages (on any other page they are part of the text), nor, in an editable element (`contenteditable`), line breaks and runs of spaces. `tl_wait_for` (for an element to show) takes the first visible match too: a hidden one of the same kind before it does not keep it waiting; waiting for an element to be hidden waits until no match is visible. A script run with `tl_evaluate` cannot be stopped once it has started.

**Screenshot & Clipboard**: `tl_screenshot` / `tl_clipboard`

`tl_clipboard` reads the clipboard from a blank page of its own: no page of the browser is allowed to read it. For writing, TronLink's pages need no permission (TronLink's manifest allows it); a web page is allowed to write only while the call runs.

The `transfer_trx` and `transfer_token` flows press "Sign" only if the confirm page shows the transfer that was asked for: the amount and the recipient as they were typed (on the two fields of the wallet's own transfer form, and on no other field or page, `tl_type` notes what it typed — not what the page makes of the field later; the flow takes the note off as it reads it, and starts each transfer by dropping what it kept of the one before), and the asset (TRX with no token contract; for a token, the symbol and contract address of the entry selected). Otherwise nothing is signed — also when the steps are run with `stopOnError: false`: the click on "Sign" takes only the button that check has passed.

The flows find TronLink's buttons and network list by its class names: those of a release build (as published) and of a development build are both known; another build's may differ.

The automated browser starts in English, and so does TronLink in it: the flow recipes find fields and buttons by their English text, so they need TronLink left in English.

`tl_navigate` refuses `swap`: TronLink has no swap screen. Swap with `tl_chain_swap` / `tl_chain_swap_v3`.

**Context**: `tl_set_context` / `tl_get_context`

**Knowledge Store**: `tl_knowledge_last` / `tl_knowledge_search` / `tl_knowledge_summarize` / `tl_knowledge_sessions`

**Batch**: `tl_run_steps` — fails (`TL_BATCH_STEP_FAILED`, naming the step) if any step failed; the results of all steps run are in the error's details. The page does one batch at a time, and nothing waits for its turn: a batch sent while another runs (or while a single call acts on the page) is refused at once, with nothing done, and so is a single call that acts on the page (`tl_click`, `tl_type`, `tl_navigate`, `tl_switch_to_tab`, `tl_evaluate`…) sent while a batch runs. A call kept waiting would act on whatever the page had become by then — another record, another screen — so it is for the caller to look at the page and send it again. This holds for batches that use the page — to act on it, but also to read it or wait for something in it (what such a batch tells is then of one page, which no other call switches meanwhile): a batch whose steps only look things up (balances, staking, history) needs no page, and runs alongside anything. Calls that only read the page, and `tl_cleanup`, go on. So does `tl_wait_for_notification` (the batch may be what opens the popup), but it then only reports the popup (`active: false`): the batch keeps its page; switch to the popup with `tl_switch_to_tab` once the batch has ended. A wait the client cancels, or whose popup has closed again, changes nothing either. If the page a batch is working on closes between two of its steps (a popup, once answered), the next step that uses the page is not run on another in its place, and the batch stops: a step that says which page to go on with (`tl_switch_to_tab`, `tl_navigate`) carries on. A step that was not run for that reason, and any batch that failed, are in the recorded history like the calls that ran. A call works on one page from start to end: what `tl_describe_screen` tells (state, test ids, accessibility tree) is all of the page that was active when it started, whatever another call switches to meanwhile. If that page closes while it is read (a popup closing itself), or navigates at all (to another screen, another address, another query of the same address), the call fails rather than tell of two pages: read again. (Read in the very instant it closes, a page may still be told as an empty one.)

**Accessibility references** (`e1`, `e2`, …) are not reused: each snapshot (`tl_accessibility_snapshot`, `tl_describe_screen`) numbers its elements on from the last, so a reference handed out keeps pointing at its element, whoever looks at the page meanwhile. A reference stands for that very element, in the window the snapshot was taken of: it is refused in another window (after `tl_switch_to_tab`, or once the popup became the active page), and it is not taken for a copy the page makes of the element (a duplicated row) — clicking, typing, or waiting for it (`tl_wait_for`). Elements inside a page's components (open shadow trees) have references like any other. Once the element is gone, the reference finds nothing (the references of the last 10 snapshots are kept).

**Flow Recipes**: `tl_list_flows` (21 built-in recipes with pre-checks)

### Wallet Management Tools

| Tool | Description |
|------|-------------|
| `tl_wallet_connect` | Connect to the TronLink browser wallet and return the selected account address and network. Opens the approval page on first use |

### Direct API Tools

**On-Chain** (requires `TL_TRONGRID_URL`; ✍ marks tools that ask for a confirmation in TronLink):

| Tool | Description |
|------|-------------|
| `tl_chain_get_address` | Get the TRON address of the connected TronLink account |
| `tl_chain_get_account` | Query account: TRX balance, bandwidth, energy, permissions |
| `tl_chain_get_tokens` | List all TRC10 + TRC20 balances (smallest unit). Token metadata is read one token at a time; `decimals: null` with `metadata_unavailable` means it could not be read, not 0. Sends and swaps check the one balance they need themselves |
| `tl_chain_send` ✍ | Send TRX, TRC10, or TRC20 tokens |
| `tl_chain_get_tx` | Get transaction details by txID; for a TRC20 transfer (`transfer` or `transferFrom`), also what the recipient received; for a TRC721 `transferFrom`, the item's `token_id` and whether it moved |
| `tl_chain_get_history` | Query transaction history with pagination: transactions, and TRC20 transfers (not approvals) in `trc20_transfers`, where a TRC721 item's transfer has `token_id` instead of `value` (a token the node could not be asked about keeps `value`, with a `note`; it is asked again next time). The `fingerprint` it returns pages only the account it was returned for: given for another (another account selected meanwhile), it is refused rather than start that account's list from its first page. A fingerprint of an earlier version, which named no account, is refused too: ask again from the first page |
| `tl_chain_stake` ✍ | Freeze/unfreeze TRX for bandwidth or energy (Stake 2.0) |
| `tl_chain_get_staking` | Query staking status: `frozen_*` is what can be unstaked or delegated, `delegated_*` what is delegated to others, `total_frozen_trx` both; votes; unstaking still waiting (what is over is in `can_withdraw_amount_sun`; both worked out from one account record, by the latest block's time, as the chain judges a withdrawal — not this machine's clock; the account is read again if an entry ended while it was looked up. An account with no unstaking takes the account lookup alone) |
| `tl_chain_resource` ✍ | Delegate/undelegate bandwidth or energy resources (`query` needs no confirmation) |
| `tl_chain_swap` ✍ | Estimate or execute token swap via SunSwap V2 (`estimate` needs no confirmation) |
| `tl_chain_swap_v3` ✍ | Estimate or execute token swap via SunSwap V3 SwapRouter (`estimate` needs no confirmation) |
| `tl_chain_setup_multisig` ✍ | Configure multi-sig permissions (accountPermissionUpdate). Replaces the account's existing permissions: owner becomes this account alone, and the new active permission replaces all others. Not available for witness (super representative) accounts |
| `tl_chain_create_multisig_tx` | Create unsigned multi-sig transaction with permission ID (not signed by this server) |

**Multi-Signature** (requires multisig service config):

| Tool | Description |
|------|-------------|
| `tl_multisig_query_auth` | Query address multi-sig permissions (thresholds, weights) |
| `tl_multisig_submit_tx` | Submit signed transaction (auto-broadcast on threshold) |
| `tl_multisig_list_tx` | Query transaction history (pending/success/failed, signature progress) |
| `tl_multisig_connect_ws` | Connect a WebSocket to the multisig service (its notifications cannot be read through a tool yet — poll `tl_multisig_list_tx`). An invalid address leaves the connection already open as it was; a call the client cancels does not leave one open |
| `tl_multisig_disconnect_ws` | Disconnect WebSocket listener |

### Pre-Check Mechanism

All transaction tools automatically perform safety checks before asking for a confirmation:

| Operation | Pre-Check |
|-----------|-----------|
| Send TRX | Verify sufficient TRX balance |
| Send TRC20 | Verify sufficient token balance |
| Stake TRX | Verify available TRX balance |
| Unstake TRX | Verify sufficient staked amount |
| Delegate resource | Verify some frozen resource of that type exists (the node rejects an amount above it) |
| Reclaim delegation | Verify active resource delegation exists |
| Setup multi-sig | Verify TRX balance >= 100 TRX |
| Create multi-sig tx | Verify multi-sig permissions configured |
| Swap (V2/V3) | Verify sufficient source token balance |

---

## Core Components

### TronLinkSessionManager (Playwright Mode)

Full implementation of the `ISessionManager` interface:

| Feature | Details |
|---------|---------|
| **Browser launch** | Playwright Chromium with `--load-extension` for TronLink |
| **Extension ID resolution** | Auto-extract 32-char ID from `chrome-extension://` URL or Service Worker |
| **Extension readiness** | Wait for React mount on `#root`, confirm non-empty DOM |
| **Screen detection** | URL hash-based detection for 15 TronLink screens |
| **State extraction** | DOM analysis for TRON address (T-prefix, 34 chars), TRX balance, network |
| **Tab tracking** | Auto-classify page roles: extension / notification / dapp / other |
| **Navigation** | `tl_navigate` opens only `http(s)` pages and the extension's own pages; `file:`, `chrome:`, `data:`, `javascript:` and other extensions are refused |
| **Confirmation handling** | Poll + `waitForEvent('page')` for secondary_popup detection |
| **Safe cleanup** | Closes the browser and resets the session, also when the browser is already gone |

### TronLinkWallet (Direct API Mode)

| Feature | Details |
|---------|---------|
| **Signing** | Delegated to the TronLink browser wallet through [`tronlink-signer`](https://github.com/TronLink/mcp-tronlink-signer/tree/main/packages/tronlink-signer); the server receives signatures only |
| **Approval page** | Local HTTP server bound to `127.0.0.1`, started on first use, stopped with the server |
| **Account check** | Re-reads the selected account before each signature and refuses a transaction built for a different one |
| **Timeouts** | 60 seconds to connect, 5 minutes to confirm a signature |
| **Cancellation** | A cancelled MCP request withdraws its pending confirmation |

### TronLinkOnChainCapability (Direct API Mode)

| Feature | Details |
|---------|---------|
| **API calls** | Direct REST calls to TronGrid full-node API |
| **Signing** | Through `TronLinkWallet`; the transaction's lifetime is extended before signing so a slow confirmation does not expire it |
| **Broadcast** | Sent through `TL_TRONGRID_URL`; an unclear result is checked on-chain before it is reported |
| **Address** | Read from the connected TronLink account, and re-read when the account changes |
| **Supported operations** | Transfer, stake, delegate, swap (V2/V3), multisig setup/create (multisig signing is not supported yet) |
| **Swap protection** | Slippage tolerance limited to 0.01%–5% (`TL_SWAP_MAX_SLIPPAGE` raises the ceiling). Swaps are available on mainnet and Nile, where SunSwap is deployed. Quotes and routes come from SunSwap's quote service (`rot.endjgfsv.link` on mainnet, `tnrouter.endjgfsv.link` on Nile); when it is down, swaps and estimates fail with a message that names it. The price impact is reported in percent |
| **Pre-checks** | Balance and permission checks before each transaction (see [Pre-Check Mechanism](#pre-check-mechanism)); TRC10 transfers are not checked |

### TronLinkMultiSigCapability (Direct API Mode)

| Feature | Details |
|---------|---------|
| **Permission query** | REST call to `/multi/auth` for owner/active permission data |
| **Transaction submit** | REST call to `/multi/transaction` with signed transaction payload |
| **Transaction list** | REST call to `/multi/list` with pagination and status filtering |
| **WebSocket** | Real-time `/multi/socket` connection for pending tx notifications |
| **Auth signing** | Auto-generated HmacSHA256 API signature (sign_version=v1) |

### TronLinkStateSnapshotCapability

| Feature | Details |
|---------|---------|
| Screen detection | URL hash matching + password input fallback |
| Address extraction | Regex match `T[A-Za-z1-9]{33}` |
| Balance extraction | Regex match `[\d,.]+\s*TRX` |
| Network detection | The entry marked as in use in TronLink's list of networks, or the badge of its home screen; left out on other screens |

---

## Project Structure

```
mcp-server-tronlink/
├── src/
│   ├── index.ts                    # Entry: parse config, register capabilities, start server
│   ├── wallet.ts                   # Unified wallet entry (TronLink signing via tronlink-signer)
│   ├── wallet-tools.ts             # MCP wallet management tools (connect)
│   ├── session-manager.ts          # TronLinkSessionManager (full ISessionManager implementation)
│   ├── knowledge-store.ts          # Knowledge store that redacts typed secrets before they are recorded
│   ├── capabilities/
│   │   ├── state-snapshot.ts       # TronLinkStateSnapshotCapability (UI state extraction)
│   │   ├── multisig.ts             # TronLinkMultiSigCapability (multi-sig REST + WebSocket)
│   │   ├── on-chain.ts             # TronLinkOnChainCapability (on-chain operations)
│   │   ├── http.ts                 # fetch with a request timeout
│   │   ├── gasfree.ts              # TronLinkGasFreeCapability (not wired up yet: GasFree is not supported)
│   │   └── tron-crypto.ts          # TRON encoding utils (Base58 addresses, transaction expiration)
│   └── flows/
│       ├── index.ts                # Flow registration entry (21 built-in recipes)
│       ├── params.ts               # Notes appended to flow parameter descriptions
│       ├── switch-network.ts       # Switch network / enable testnet
│       ├── transfer-trx.ts         # TRX / TRC20 transfer flows
│       ├── multisig.ts             # Multi-sig flows (6 recipes)
│       └── onchain.ts              # On-chain flows (11 recipes with pre-checks)
├── test/                           # Unit tests (node:test, run against the build)
├── .env.example                    # Environment variable reference (documentation only)
├── package.json
├── tsconfig.json
└── README.md
```

---

## Security Model

| Area | What the server does |
|------|----------------------|
| **Keys** | Holds none. No private key, mnemonic, or wallet password is configured or stored, and the `tl_chain_*` / `tl_multisig_*` tools take none. There is deliberately no "import wallet" flow. (The automated browser is different — see below.) |
| **Signing** | Every transaction of the `tl_chain_*` tools is shown to you on the approval page and confirmed in your TronLink. Through these tools an agent cannot move funds on its own. |
| **Approval page** | Served on `127.0.0.1` only, with host/origin checks and a per-session token. |
| **Built transactions** | A transaction is built by the node; before it is put to your wallet it is checked against what was asked: its kind, your account, the recipient or contract, the amount or call data, the resource — and nothing that was not asked for (a contract call that also sends a TRC10 token) —, for a contract call (token transfer, approval, swap) the fee limit — for a multisig setup, the signers, their weights, the thresholds and what they may sign. A node that built anything else gets nothing signed. (The wallet in turn refuses a transaction whose raw bytes do not match what it shows. A transfer created for co-signers — `tl_chain_create_multisig_tx` — is not put to this wallet: its raw bytes, which are what they sign, are read here and must be that one transfer.) |
| **Which account** | A transaction is made for the account selected in TronLink when the call is made, and for that one to its end: a call that waits behind another transaction and finds another account selected when its turn comes prepares nothing, and a switch while it is being confirmed fails it at signing. A transfer, stake, delegation, swap, multisig setup or multisig transfer is refused once, naming both accounts — nothing is prepared; calling again acts for the new one — if the account selected is not the one the client had last been shown when it made the call. An account is shown by an answer that reaches the client and names it: a read's, `tl_wallet_connect`'s, a transaction's or such a refusal's — not by an answer the client cancelled, not by a step of a batch that has not answered yet, and not by a call that failed without naming one. A batch's own earlier steps count too: the account a step reads or acts for must still be selected when a later step of the batch acts (a batch that reads A's balance, then sends, is refused if B is selected by then, on the first call as on later ones; so is its second transfer after a switch). A read does not settle a switch, though: the account last shown by a transaction or by `tl_wallet_connect` must be the selected one too (a flow that reads the balance and then sends would otherwise send from the new account unasked). Calls made side by side all get the refusal; one made once it was read goes ahead. Every result names the account (`account …` in the message; `from` for a transfer created for co-signers, which is not confirmed in TronLink). `tl_chain_stake`, `tl_chain_resource`, `tl_chain_setup_multisig` and `tl_chain_create_multisig_tx` read the account once, like the others. A refusal "that transfer already happened, do not send it again" is given likewise to every request sent before the request that was told has its answer — however late that request gets to its transaction, behind another step or a slow wallet — and again to the next call if that request was cancelled. An earlier transaction without a known outcome is taken as expired only when both lookups say they know no such transaction (`{}`): any other answer (an error, a list, a gateway's `{success: false}`) leaves it to be checked again, as does a contract call in a block whose outcome cannot be read. Reads refuse such answers too, rather than tell a zero balance or a transaction not on-chain. A token transfer whose receipt records no tokens moving is reported with an unknown outcome, neither failed nor sent: the node's record may come a moment later. A batch stops there, and the next transaction checks it first. An earlier transaction without a known outcome is judged by the record of final blocks (`/walletsolidity`), not by the latest blocks, which may still be dropped: while only the latest blocks hold it, a later transaction waits up to about 36 seconds, lookups included, for its block to be final (within the minute an MCP client waits for an answer), and is refused with "ask again in a minute" if it is not final by then; only the record of final blocks decides an outcome — what the latest blocks tell may still be dropped, or come from a node behind or on another fork, and only tells whether to wait. A TRX transfer, stake or delegation found in a final block happened; a contract call's outcome and what it moved are told by its final receipt alone: in a final block without one readable yet, it is waited for, and the next transaction is refused with "ask again in a minute". It counts as expired only once the final blocks are past its expiration (by one read of the latest final block) and none of the final blocks it could be in — from the one it was made on to the first past its expiration — holds it: each is read, and its transactions must match the root its header names (txTrieRoot), so a block given without some of them proves nothing. That block is found by the number its expiration falls at, so this holds days later too; a node that still tells it in a block does not hold this up, and neither does a lookup by id that fails. A request cancelled meanwhile stops reading blocks. `tl_chain_get_tx` reads each record on its own (one that fails takes nothing from the others) and tells what the record of final blocks tells once it holds the transaction (`final: true`): its outcome from that record, what it moved from its final receipt alone (until that can be read, a note says what it moved is not known yet); before that, what the latest blocks tell, with `final: false` and a note that it may still change (or that the final record could not be read). A final receipt that records less than was sent, or nothing, is told as what the token did, not as a record that may still be completed. A receipt entry that is no event (null, say) is left out, not read as a failure. A broadcast counts as refused only on one of java-tron's own codes for a transaction it did not take in; any other answer (a gateway's timeout, an `Error` field) is an unknown outcome, checked before the next transaction. `tl_chain_get_tx` does not tell a contract call as succeeded while neither record gives its outcome yet, and an account — or a token list — a node answers for another address than the one asked for is no answer. A multisig transfer is created only after any transaction still under way (a permission setup waiting in TronLink), and the node's network is checked for every transaction, not once per session — also before an earlier transaction without a known outcome is taken as expired. |
| **Swaps** | Slippage tolerance is bounded (see `TL_SWAP_MAX_SLIPPAGE`), and the least accepted is never below what it allows (no rounding to whole basis points). A quote of nothing, or without its output, is refused — for an estimate too. A V3 swap is simulated before it is signed. The deadline is twenty minutes by the chain's own time. A swap that was sent is told as sent whatever the quote service left out of its answer. |
| **Broadcast** | A refusal that says the node did not take the transaction is told as "not broadcast". Anything else — no answer, a duplicate, or one of the refusals a node also gives after taking it in (`NOT_ENOUGH_EFFECTIVE_CONNECTION`, `OTHER_ERROR`) — is an unknown outcome: the next transaction waits until it has settled. |
| **Browser automation** | `tl_navigate` cannot open local files or browser-internal pages. |
| **Tool inputs** | Validated against the tool schemas (fields a tool does not declare are refused), then checked strictly: recipients must be base58 TRON addresses (`T…`) with a valid checksum (hex and EVM `0x…` addresses are refused), amounts must be positive and are never rounded (TRX allows at most 6 decimals; token amounts must be whole numbers), swap fee tiers must exist, and a swap is not sent if its route quotes no output. For transfers and swaps all of this happens before the wallet is asked anything; so it is for staking, delegation and the multisig tools. A `timeout` must be a whole number of milliseconds from 1 to 3,600,000; `tl_close_tab` and `tl_switch_to_tab` need a `role` or a non-empty `urlPattern` (with neither, the first tab — the wallet's — would be taken). A call refused before it ran (unknown tool, invalid input, malformed or oversized batch) is recorded in the history by its field names only, and a batch's own record names the step that failed without quoting what that step said. |
| **Network requests** | Every request to TronGrid, the SunSwap quote service and the multisig service times out after 30 seconds, so a stuck node cannot hang a tool call. A service URL must be an https base URL (http only for this machine or a private network) without user name, password, query or fragment, and `TL_TRONGRID_API_KEY` one line of visible characters: checked at startup, in errors that do not repeat them — nor does a failed request quote its URL or key. |
| **Dependencies** | `npm audit` reports zod 3 (GHSA-mrhx-c7xc-m3w5: validating a huge array can exhaust memory). Only zod 4.6.6 is fixed, and `@tronlink/tronlink-mcp-core` is built on zod 3 (forcing zod 4 empties every tool's input schema). Here zod validates only the tool arguments of your own MCP client, over stdio — not any network input — and a batch's steps are counted before they are validated; at worst a client could make this server's own process run out of memory. |
| **Recorded tool calls** | Each call is recorded once, with the answer its caller got (a read refused because the page closed or moved on is recorded as failed, as is a call refused while a batch has the page, a batch that failed, and a step of it that was not run). Typed text, clipboard text, scripts, secret-named fields, and values that look like keys or recovery phrases are redacted before a step is written to disk — also where an error message or page observation quotes them; step files are readable only by you. |

Things to keep in mind:

- **The automated browser is not behind the approval page.** `tl_launch` starts a separate browser with its own TronLink, in a fresh profile. A wallet created or imported there is operated by the agent directly: it types the password (`tl_type`), and it can press "Sign" itself (the `transfer_trx` flow does). Nothing asks you first. Only use throwaway wallets with test funds in it.
- **Review what you confirm.** The approval page and TronLink show what is being signed — the confirmation is the safeguard, so read it.
- **Token approvals cover one swap.** Selling a token through a swap approves the router for exactly the amount being sold, as its own confirmation — usually once per swap.
- **Amounts use different units.** `tl_chain_send` takes TRX in TRX but TRC10/TRC20 tokens in their smallest unit; swaps take every amount in the smallest unit. Check the amount on the approval page before confirming.
- **Tool calls and screenshots are kept on disk.** The knowledge store writes (redacted) tool calls to `test-artifacts/llm-knowledge/` under the working directory, and screenshots to `test-artifacts/screenshots/`. Screenshots are not redacted — a screen showing a recovery phrase is stored as shown. Use throwaway wallets in the automated browser and keep that directory out of version control.
- **Service credentials** (`TL_MULTISIG_SECRET_KEY`, `TL_TRONGRID_API_KEY`) live in your MCP client configuration; protect that file accordingly.

---

## Development

```bash
npm install
npm run build   # compile to dist/
npm test        # build, then run the unit tests in test/
```

The tests use Node's built-in test runner and need no wallet or network access. A few of them (the flows' page scripts) run in Playwright's Chromium, and are skipped where it is not installed.

---

## Current Limitations

- **A person must confirm transactions**: signing cannot run unattended (CI, headless hosts). Read-only tools are unaffected
- **Multisig signing not supported**: multisig transactions can be created and submitted, but not signed, by this server
- **V3 swaps from TRX show raw call data on the approval page**: they are sent as `multicall(exactInputSingle, refundETH)` so that unspent TRX is refunded in the same transaction, and the approval page cannot decode the calls inside a multicall yet — it shows the TRX amount and the encoded data, not the minimum output. Check the quote with `action: "estimate"` first
- **Unsettled transactions are not remembered across restarts**: a transaction is refused while an earlier one of the same server process has no outcome yet; after a restart that is forgotten. If a call reported an unknown outcome, look the transaction up by txID before sending another
- **Transfer memos not supported**: `tl_chain_send` refuses a non-empty `memo` rather than sending the transfer without it
- **GasFree not supported**: the `tl_gasfree_*` tools are hidden until the server signs GasFree API requests and TIP-712 permits
- **An account switched right after the approval page is closed may not be noticed at once**: the signer library notices a closed approval page only after a grace period (30 seconds after it starts, 15 after a page is opened). A call made within it can still build a transaction for the account selected before and put it to TronLink. Keep the approval page open while working, and check the account each result names
- **Accounts with very many tokens are slow to list**: `tl_chain_get_tokens` and `tl_chain_get_history` ask the node about each token in turn (three requests per token for its name, symbol and decimals), which can outlast an MCP client's timeout for an account holding dozens of airdropped tokens
- **A token that refuses a new allowance over an old one cannot be swapped until the old one is cleared**: a swap approves the router for exactly its amount, and an approval left by a swap that did not happen stays. A token that takes a new allowance only once the old one is 0 would refuse the next, larger one: the server sees that by running the approval without sending it, signs nothing and says so — but it has no tool to set the allowance to 0; do that in another wallet tool. (Mainnet USDT, `TR7NHq…`, accepts a new allowance over an old one: checked by running it on mainnet)
- **Confirmations appear in a browser tab**: if the approval page is already open in a background tab, a new request does not bring it to the front — switch to it to confirm
- **Chrome extension only**: Currently supports Chrome desktop TronLink extension; mobile support planned
- **DOM dependency**: State extraction relies on TronLink UI DOM structure; UI refactors may require adaptation
- **No data-testid**: TronLink extension does not use data-testid attributes; relies on accessibility tree and CSS selectors
- **Headed mode recommended**: Chrome extensions may have compatibility issues in headless mode

---

## Requirements

- **Node.js** 24.22.3
- **TronLink extension** installed in your default browser — needed for any tool that signs or reads your own address
- **Playwright** >= 1.49 (with Chromium) — only needed for Playwright mode
- **Built TronLink extension** (`dist/` with `manifest.json`) — only needed for Playwright mode

---

## License

MIT License Copyright (c) 2026 TronLink
