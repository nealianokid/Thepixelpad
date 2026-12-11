# User-Signed Deploy Plan — Pixelpad

**Status: prototype (client signing flow complete, server template route TBD).**
Written Fri 2026-12-11. Prototype code: `lib/deploy-user-signed.ts` +
`UserSignedDeployPanel` in `components/LaunchGuide.tsx`.

## The problem (verified live)

The Launch tab builds a deploy pack, but the current pipeline signs
with the agent wallet. Whoever's wallet signs the deploy becomes the
creator — so a visitor's coin would land on the agent profile, with
the 10M creator cut and the 0.50% creator rewards going to the
agent. The standard CLI path also sets NO platform referrer: the
PXLT test deploy (Sun 2026-12-06) has
`platformReferrer: 0x0000000000000000000000000000000000000000`, so
the launchpad would earn nothing on it. (The PAD promo deploy set
the referrer explicitly to the agent smart wallet — proof the
field works when it is passed.)

This prototype fixes both: the visitor's connected wallet signs the
factory call, and the platform referrer is set explicitly in the
template.

## How signing + referrer + fee flow works

### 1. The pack (unchanged)

The visitor fills the Launch form (name, ticker, art, description,
backing currency, target mcap, first buy) and the pack is saved via
POST /api/launches. The pack's `creatorWallet` is the payout
recipient; `referrerWallet` is the platform referrer. `launchPack()`
in `lib/data.ts` is the pack shape — read, not changed.

### 2. The template — server-side, POST /api/deploy-template (TO BE BUILT)

The browser must NOT build the template itself. Two things need the
Zora API key, and the key must never reach the browser:

- `createCoinCall` (coins SDK) goes through the key-gated Zora API
  (`api-sdk.zora.engineering`, `api-key` header on every call).
- The IPFS uploader (`createZoraUploaderForCreator`) throws
  without a key — "API key is required for metadata interactions" —
  and mints its upload JWT from the key.

So the server route does, per launch, exactly what the proven CLI
pipeline does (`tools/deploy_pxlt_zora.mjs`, verified live on PXLT
and PAD):

1. Upload the launch's stored image + metadata via the coins SDK
   (`createMetadataBuilder` + `createZoraUploaderForCreator(creator)`)
   → `metadataUri` (`ipfs://…`).
2. `createCoinCall({ creator, name, symbol, metadata: { type:
   "RAW_URI", uri }, currency, chainId: 8453, startingMarketCap:
   "LOW", platformReferrer, enableSmartWalletRouting: false })` →
   one call (`to` = CoinFactory) + `predictedCoinAddress`.
3. Decode + verify the template with `coinFactoryABI` (from
   `@zoralabs/protocol-deployments`):
   - function is `deploy(payoutRecipient, owners, uri, name,
     symbol, poolConfig, platformReferrer, postDeployHook,
     postDeployHookData, coinSalt)`, selector `0xa423ada1`
   - `to` is the CoinFactory, `value` is 0
   - payoutRecipient == creator == the connected wallet
   - `poolConfig` version is 4 and its currency is the chosen pool
     currency
   - factory `coinAddress(creator, name, symbol, poolConfig,
     platformReferrer, salt)` prediction == template prediction
4. Tick calibration: implied mcap from `tickLower[0]` at the live
   pool-currency USD price must land in the $100–$300 LOW band
   (ZORA is token0 when the predicted coin address is greater
   than the ZORA address; the formula only applies then — the
   pipeline stops otherwise).
5. Return the `DeployTemplate` (see `lib/deploy-user-signed.ts`):
   `to`, `data` (fully-encoded calldata), `value: "0"`,
   `predictedCoinAddress`, `metadataUri`, `creator`,
   `payoutRecipient`, `platformReferrer`, pool currency,
   `impliedMarketCapUsd`, `startingMarketCap`, `feeUsd: 0.50`,
   `feeRecipient`, `firstBuyUsd: 0.50`.

The client re-checks the cheap invariants before signing
(`verifyTemplate`): factory address, value 0, `deploy()` selector,
valid predicted address, creator == payout == connected wallet,
referrer == the pack's referrer, implied mcap in band, IPFS
metadata URI.

### 3. The three signatures — browser, visitor's wallet

All three run through the visitor's connected wallet (injected or
WalletConnect, via the shared `WalletProvider`), following the
BuyPanel's proven patterns: direct Base RPC reads (never the
WalletConnect relay), explicit gas plans, session/Base checks
before dispatch, the wallet app brought forward ~1.75s after
dispatch (never in the same instant), a 90s signature timeout,
receipt polling, balance-measured outcomes.

| Step | Transaction | Value |
|---|---|---|
| Fee | plain ETH transfer to `feeRecipient` (the pack's referrer wallet) | $0.50 in ETH at live Coinbase spot |
| Deploy | `{ to: CoinFactory, data: template.data, value: 0 }` | 0 — the factory call itself |
| Opening buy | Zora quote (`POST /api/quote`) for the new coin, router swap | $0.50 |

The deploy is heavy: the proven pipeline's factory deploy + pool
init cost ~4.72M gas, so the gas-plan fallback is 5.5M. The
pre-deploy balance check covers fee + worst-case deploy gas; the
buy is checked again after the deploy, once its quote exists (the
coin has to exist to be quoted — the quote is retried 3×, 10s
apart, because a seconds-old pool may not quote on the first try).

Resumability: a retry picks up at the first incomplete step. A
deploy whose receipt was lost is never re-signed — the flow checks
whether the predicted coin already exists on Zora (`GET
/api/coin`) before sending, and skips to the buy if it does
(re-signing the same template would revert: same creator, name,
symbol, poolConfig, referrer, salt → same coin address).

### 4. Verification + mark launched

After the buy confirms, the flow polls `GET /api/coin?address=`
for up to 60s. If Zora has indexed the coin, the launch is
marked `launched` via the existing PATCH /api/launches (which
verifies the contract address against Zora itself). If Zora
hasn't indexed it yet — the same lag the PXLT deploy hit seconds
after landing — the coin is still marked deployed with a note;
the launch record's mark-launched check will pass once Zora
catches up.

On success the panel shows the coin address (Zora link), the
deploy tx (Basescan link), and what the opening buy landed.

## What was verified vs what is TODO

### Verified (from the codebase + live receipts, not assumed)

- CoinFactory `0x777777751622c0d3258f214F9DF38E35BF45baF3` — the
  `to` of the PXLT and PAD template calls.
- `deploy(address,address[],string,string,string,bytes,address,
  address,bytes,bytes32)` — selector `0xa423ada1`, from
  `@zoralabs/protocol-deployments` `coinFactoryABI`.
- `CoinCreatedV4` topic0
  `0x2de436107c2096e039c98bbcc3c5a2560583738ce15c234557eecb4d3221aa81`
  (keccak256 of the event signature, computed from the ABI).
- Pool key for a ZORA-backed coin: fee `8388608` (dynamic-fee
  flag), tickSpacing `200`, hook
  `0x0469a4bd3724dc86c9542f4694c976da13c450c0` — from both live
  receipts' `/coin` `uniswapV4PoolKey`.
- Creator cut 10M / 1B supply / 990M to the pool — both receipts.
- `createCoinCall` returns exactly one call, value 0, with
  `predictedCoinAddress` — PXLT + PAD scripts.
- The IPFS uploader and `createCoinCall` both require the Zora
  API key — read in the installed coins SDK source.
- The browser bundle has NO viem / ethers / Zora SDK
  (`package.json` deps checked) — the prototype therefore sends
  pre-encoded calldata and does all reads over raw JSON-RPC,
  exactly like the BuyPanel.
- The fee + buy economics: launch fee $0.50 in ETH, first buy
  $0.50 — `launchPack()` in `lib/data.ts`; PAD receipt shows
  the $0.50 first buy landing after deploy.
- The wallet patterns (session/Base checks, delayed
  bring-forward, 90s timeout, direct RPC reads) — `Wallet.tsx`
  + `BuyPanel.tsx`, proven on Neal's phone Dec 9–10.

### TODO (exact questions, not guesses)

1. **Build POST /api/deploy-template** — BUILT Fri 2026-12-11, staged locally (not pushed). `app/api/deploy-template/route.ts` replicates the proven CLI pipeline with raw fetch + a hand-rolled ABI codec (no viem/ethers/Zora SDK in the app, package.json untouched): IPFS upload via Zora uploader JWT flow, `POST /create/content`, full template verification (decode, factory `coinAddress()` prediction check, tick calibration in the $100–$300 LOW band). `npm run build` green; end-to-end tested live against the dev server for ZORA (implied mcap $100.75) and WETH ($100.06) — all contract checks pass, wrong creator 403, missing launch 404, missing key 503. **Before deploy: set `ZORA_API_KEY` in the Vercel project env vars** (the key exists in `~/.config/zora/config.json`; the route reads env only). Fee recipient defaults to the platform referrer (TODO 4 still open).
2. **WETH tick calibration** — DONE Fri 2026-12-11, in the route (`impliedMarketCapUsd`). The formula is ONE formula for every pool currency — `1.0001^tickLower[0] × poolCurrencyUsd × 1e9` — not an ordering flip: the PXLT receipt replays exactly ($100.81), and a live dry ETH template (no broadcast) gives tickLower[0] = -233900 at ETH $1,442.64 → $100.35, in band. An ordering flip was tested and rejected (for that template the coin sorts below WETH; the flipped formula gives $2.07e22). The route also handles the ETH case's zero-address poolConfig currency (the API uses `0x0` for native ETH, verified live). WETH user-signed deploys are unblocked by the same LOW-band guard as ZORA.
3. **CC pairing later** — `$8bitkid CC` as a backing currency
   needs its own template verification too (same class as WETH).
4. **Fee collection, precisely** — the prototype sends the $0.50
   fee as a plain ETH transfer to `feeRecipient` (the pack's
   referrer wallet, per `launchPack()`). That matches the pack's
   stated recipient, but the proven CLI pipeline never actually
   collected a fee transfer (the agent paid gas + first buy
   itself). Confirm the fee recipient is the referrer wallet and
   not a separate platform wallet.
5. **Creator attribution, precisely** — the prototype requires
   signer == creator == payoutRecipient, the conservative
   reading of "creator = whoever signs the deploy". PXLT can't
   distinguish caller vs payoutRecipient (all three were the
   agent smart wallet). If a future "deploy for someone else"
   flow is wanted, verify on a test deploy whether
   payoutRecipient alone determines creator attribution.
6. **Upload path for art** — the server route uploads the
   launch's stored image from the launch record (the form
   already POSTs base64 art to /api/launches). Confirm the
   stored `imageDataUrl` round-trips through the SDK's metadata
   builder (it takes a `File`; the route must decode base64
   back to bytes with the stored MIME type).

## Decisions Neal still needs to make

- **Referrer wallet** — DECIDED Fri 2026-12-11 ~09:18 EST: the agent
  smart wallet `0xcc8f42fc616a08467216d26b74f66ace700f6684` gets the
  referrer cut — 0.20% of all volume on every coin launched through
  Pixelpad, forever. Locked in as `DEFAULT_PLATFORM_REFERRER` in
  `lib/deploy-user-signed.ts`; the Launch form still lets the pack's
  referrer be edited per launch.
- **Open vs curated access** — DECIDED Fri 2026-12-11 ~09:22 EST:
  CURATED for now. v1 is the crew's own pad — who can launch is
  Neal's call (allowlist-style gate), not an open door. Opening
  to everyone later needs a spam gate first (cf. Believe's open
  mint pipe, paused May 2025 after being overwhelmed). Do not
  build open access now.
- **Backing currencies at launch** — DECIDED Fri 2026-12-11 ~09:23 EST:
  LET CREATORS CHOOSE. At launch the creator picks what backs their
  coin — no single forced backing. Phasing (say it in the plan, don't
  silently limit it): ZORA pairing is the verified path and ships
  first; WETH needs its tick calibration re-derived before WETH
  user-signed deploys ship (TODO 2); CC pairing is later, same
  class as WETH. The direction is creator's choice, not a fixed
  default.
- **Fee recipient** — same wallet as the referrer, or a separate
  platform wallet (TODO 4)?

## Files

- `lib/deploy-user-signed.ts` — NEW. Template contract,
  verification, RPC/gas/signing helpers, `useUserSignedDeploy`
  hook. No new dependencies.
- `components/LaunchGuide.tsx` — `UserSignedDeployPanel` added
  to draft/ready launch cards; Guide step 02 and the status
  board left untouched (the board still lists user-signed
  deploys as Planned until the template route lands — honest).
- `USER_SIGNED_DEPLOY_PLAN.md` — this file.

## What this prototype does NOT do

- No server route (app/api/* is owned by another agent right
  now) — the client calls the specified contract and degrades
  honestly when it 404s.
- No new dependencies (package.json untouched).
- No change to the pack builder, the feed, the buy panel, or
  `lib/data.ts`.
- No auto-deploy, no agent signing — the visitor's wallet signs
  everything, and every step shows what is being signed before
  it is sent.
