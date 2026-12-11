# Portfolio — Wallet view + trade (Phase 1 + sell built, live test pending)

**Status:** Phase 1 (read-only Portfolio view + buy-more) is built
and staged locally. The **sell path (Phase 2) is also built** —
`lib/sell.ts`, `POST /api/sell-quote`, and the SellPanel in
`components/Portfolio.tsx` — and quote-proven read-only Fri
2026-12-11 (6 sell legs, no signing, no funds moved). What remains
is Neal's live phone test: he signs a real sell on his phone and
confirms the proceeds land. Nothing here has been pushed yet; the
Shell tab wiring lands with this integration.

## 1. What the tab shows

One connected wallet, every Zora coin it holds on Base, live.

| Column | Content |
|---|---|
| Coin | Art (or pixel identicon), name, `$symbol`, creator handle, pool-pairing label (e.g. `ZORA-paired`) |
| Balance | Whole tokens held — the on-chain balance, never an API figure |
| Price | Live USD price from Zora `/coin` `priceInUsdc`; `no price` when the read failed — never invented |
| 24h change | Derived from `marketCap` / `marketCapDelta24h` (same `deltaPct` as the feed) |
| Value | Balance × live price; `—` when the price is unavailable |
| Actions | **Buy more** (opens the existing BuyPanel inline) · **Sell** (opens SellPanel — see §5) · Zora ↗ · Basescan ↗ |

**Header:** total value (priced rows only, `+ unpriced` when some
rows lack a price), coins held (with unpriced count), ETH on Base
(balance + USD value), read-at time, Refresh button, and a warning
line whenever a load was partial (see §3).

**Sorting:** Value (default, priced first, unpriced last) · 24h
change · Name · Balance.

**Empty states, each with its own copy:**
- *Wallet not connected* — connect prompt (MetaMask / Coinbase /
  Rainbow / any WalletConnect wallet). Nothing is signed just to look.
- *Wrong network* — switch-to-Base prompt.
- *No coins* — "No Zora coins in this wallet yet — the on-chain
  check came back empty", with a link to browse the feed.
- *Load error* — the error in plain words + a retry button.
- *Partial load* — a yellow warning line naming what stopped
  (rate limit / gateway) and that the rows shown are partial.

**Copy rule:** neutral public-product language throughout. No
first-person, no Neal-specific, no 8bitkid-specific copy. Portfolio
is a standard tab for any visitor.

## 2. What was built (staged locally, not yet pushed)

| File | What it is |
|---|---|
| `lib/portfolio.ts` (new) | Client-side data layer: discovery, on-chain verification, pricing, ETH line, sorting. Self-contained — it does **not** import `lib/data.ts`, so it keeps building whatever happens in the other workstreams. |
| `lib/sell.ts` (new) | Sell data layer: pool-key + slot0 guard reads, Permit2 allowance checks, quote shaping, permit-signature splice. Self-contained, dependency-free TypeScript — does **not** import `lib/data.ts`. |
| `app/api/sell-quote/route.ts` (new) | Server sell-quote route: Zora `POST /quote` with legs swapped, plus the server-side 80% slot0 quote guard. Lowercases addresses, one retry on transient quoter failures. |
| `components/Portfolio.tsx` (SellPanel) | Sell UI per row: % sizes, ETH / pool-currency output, quote + guard display, Approve → Sign permit → Sell, 90s signature timeout, balance-delta receipt, WETH unwrap, onward sell as a separate step. |
| `app/portfolio/page.tsx` (new) | Standalone route — the view is deep-linkable at `/portfolio` today, before the Shell tab lands. Minimal header only; the Shell owns the full header on the home page. |
| `PORTFOLIO_SPEC.md` (this file) | This spec. |

## 3. How balances + prices are fetched and cross-checked

Three phases, in order. All reads are client-side, keyless, and
non-custodial — no key, no signature, no funds move.

### Phase 1 — Discover candidates: Zora `/profileBalances`

- `GET https://api-sdk.zora.engineering/profileBalances?identifier=<connected address>&count=20&after=<cursor>`, browser User-Agent, no API key. Verified live 2026-12-11: HTTP 200 keyless, `Access-Control-Allow-Origin: *`, so browser calls work.
- Paginated to exhaustion, capped at 25 pages (500 coins) with a
  note if the cap is hit.
- **Caveat, verified live 2026-12-11:** the response's `count`
  field overstates — the reference profile reports `count: 68`
  but the walk yields 14 unique current holdings at every page
  size (3, 5, 10, 20). The count appears to include zeroed-out
  positions (coins sold out of), while the edges return current
  holdings. The code therefore never treats `count` as a
  completeness check: the walk is complete when `hasNextPage`
  goes false. If a visitor ever reports a coin missing from
  their Portfolio, the fallback is a manual address add — a
  Phase 2 consideration, not a Phase 1 blocker.
- **It yields candidate addresses only.** The response's `balance`
  (raw wei) is a *profile aggregate* across every wallet linked to
  the profile, and `walletBalance` has been seen mis-attributed
  (verified live: querying the agent EOA returned a `walletBalance`
  of 4,835,766.19 DISCO — exactly the *smart* wallet's balance
  after the Dec 11 DCA, not the EOA's). No balance or valuation
  from this endpoint is ever displayed.

### Phase 2 — Verify on-chain: ERC20 `balanceOf`

- For every candidate, `balanceOf(connected address)` via direct
  Base RPC (`https://mainnet.base.org`, `eth_call`, 10s timeout) —
  the same direct-RPC pattern BuyPanel uses, never the wallet relay.
- On-chain is the truth. Zero on-chain = not held by *this*
  wallet — dropped, whatever the profile aggregate said. A failed
  read keeps the row with a visible warning instead of vanishing.
- Zora coins are 18-decimal ERC20s (Zora20 standard):
  whole tokens = wei / 1e18.

### Phase 3 — Price live: Zora `/coin` per held coin

- `GET /coin?address=<coin>&chainId=8453` (keyless, CORS `*`),
  batched 4 at a time, 12s timeout each.
- **Only `tokenPrice.priceInUsdc` is used for value.** Stale-field
  discipline: `totalVolume` is frozen on Zora and `marketCap` can
  be stale, so value is always on-chain balance × live
  `priceInUsdc`. `marketCap` / `marketCapDelta24h` feed the 24h
  change only. Art comes through the existing `/api/art` proxy;
  `poolCurrencyToken` and `uniswapV4PoolKey` are kept on the row
  for Phase 2.
- A coin whose price can't be read keeps its balance row with
  `price unavailable` — a price is never invented.

### ETH line

- `eth_getBalance` (direct RPC) + ETH/USD from Coinbase spot
  (GeckoTerminal WETH fallback — the same pair `getBuyQuote`
  uses). If both price sources fail, the ETH value shows `—`;
  the balance still shows.

### Rate-limit discipline

On any Zora 429/502/504, the phase in progress **stops cold**:
partial results stand, the UI says so in yellow, nothing retries
in a loop. The visitor's Refresh button is the only retry. This
is the same stop-cold rule the agent's own trading follows.

## 4. Buy-more — reused, not rebuilt

Each row's **Buy more** expands the existing `BuyPanel` inline
(`address`, `symbol`, `zoraUrl`), exactly as the coin-detail pages
use it. Everything it already does carries over unchanged:

- WalletConnect / Reown + injected wallets; MetaMask preferred;
  the visitor signs, the site never holds keys or funds.
- Quote from the existing `POST /api/quote` (Zora `/quote`,
  Pixelpad as trade referrer — the agent smart wallet
  `0xcc8f42fc616a08467216d26b74f66ace700f6684`, 0.04% trade
  referral). $0.10–$1,000 band, 5% slippage, expected/minimum
  received shown before signing, gas plan + balance check before
  dispatch, receipt measured as the post-buy balance delta.
- Same honest phases (preparing → sending → pending → done) and
  the same 90s signature timeout with a retry.

Nothing about BuyPanel was changed for Portfolio.

## 5. Sell — Phase 2 (BUILT Fri 2026-12-11; needs Neal's live phone test)

Selling is the new irreversible surface: tokens leave the
visitor's wallet, and a bad quote or a wrong route is money gone.
The path below is built as designed and quote-proven read-only
(all 6 legs — PAD→ETH, PAD→ZORA, BAGS→ETH, BAGS→WETH,
DISCO→ETH, DISCO→CC — returned executable calldata with the
guard passing; no signing, no funds moved). What still needs
Neal: a live sell on his phone, where he signs and confirms the
proceeds land.

### 5.1 What a sell is, mechanically

A sell is the mirror of the buy, through the same Zora trade
machinery — but with one extra moving part the buy doesn't have:

- **Buy:** ETH (native) → coin. One signature: the router call
  with ETH as `value`.
- **Sell:** coin (ERC20) → pool currency or ETH. The Universal
  Router pulls ERC20 input through **Permit2**, so the wallet
  must first approve the coin to Permit2 *and* approve Permit2
  to the router. That is up to **three signatures** before the
  swap itself: ERC20 `approve` → `Permit2.approve(router)` →
  router swap calldata. (Proven in the agent's own swap scripts:
  the Universal Router at
  `0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD` pulls input via
  Permit2, never via direct `transferFrom`; a missing Permit2
  approval is what made the first Universal-Router swap revert.
  Permit2: `0x000000000022D473030F116dDEE9F6B43aC78BA3`.)
- The sell flow must therefore sequence approvals with the same
  honest-phase discipline as BuyPanel (preparing → sending per
  step, per-step timeout, wallet bring-forward, clear retry) —
  and must check existing allowances first so a repeat seller
  isn't asked to approve twice.
- **As built (see §5.6), the permit signature replaces the
  on-chain `Permit2.approve` step:** a first-time seller signs
  ERC20 approve → permit → swap; a repeat seller (max approval
  already set) signs permit → swap only.

### 5.2 Quote source

Mirror the buy architecture: a server route (proposed
`POST /api/sell-quote`, same shape as `POST /api/quote`) that
calls Zora's `POST /quote` with the legs swapped:

```json
{ "tokenIn": { "type": "erc20", "address": "<coin>" },
  "tokenOut": { "type": "eth" },
  "amountIn": "<coin wei>", "sender": "<wallet>",
  "recipient": "<wallet>", "referrer": "<TRADE_REFERRER>",
  "chainId": 8453, "slippage": 0.05 }
```

- `tokenOut` is `{ "type": "eth" }` when the visitor wants ETH,
  or `{ "type": "erc20", "address": "<pool currency>" }` when
  they want the pool currency itself.
- The Zora Coins SDK documents the same legs as
  `tradeCoin({ sell, buy, amountIn, slippage })` with supported
  swaps ETH ↔ ERC20, Creator Coin ↔ Creator Coin, Content Coin
  ↔ Creator Coin, ERC20 ↔ ERC20 — the REST `/quote` is the same
  engine. **Verification step before building:** a live test
  quote for one sell of each pairing type below, tiny amount,
  confirming `/quote` returns executable calldata for ERC20
  `tokenIn`. The buy path is the only one proven in this
  codebase; the sell leg must be proven the same way, not assumed.
- Alternative considered and rejected for Phase 2: calling the
  SDK's `tradeCoin` from the browser. It would add the
  `@zoralabs/coins-sdk` dependency and move slippage/referrer
  policy into the client; the server `/quote` mirror keeps policy
  in one place and matches the buy architecture.

### 5.3 Routing per pairing type

A sell always pays the coin's **pool currency** first. What the
visitor ends up with depends on the pairing — the table is the
contract for the UI copy ("you receive" must name the real asset):

| Pairing | Direct sell pays | Onward to ETH | UI must show |
|---|---|---|---|
| **ZORA-paired** (most creator coins; standard Post flow pairs content → creator coin, creator coin → ZORA) | ZORA | ZORA → USDC → WETH → ETH. There is **no ZORA/WETH pool on Base** (proven Nov 2026) — the only route is ZORA → USDC (pool `0xEdc625B7…`, fee 3000) → WETH → ETH. | ZORA received, plus an optional second leg to ETH with its own quote |
| **WETH-paired** (e.g. BAGS, WETH-backed launches) | WETH | Unwrap WETH → ETH (1:1, no pool needed) | WETH received, unwrap offered as one tap |
| **Creator-coin-paired** (content coins, e.g. DISCO/CC, PRAY/CC) | Creator coin (CC etc.) | Creator coin → ZORA via the creator coin's own pool, then ZORA → USDC → WETH → ETH as above | Creator coin received, plus the onward chain with a quote per leg |
| **Other pool currencies** (e.g. ghostsmoke, ironwoodway, nicktess) | That token | Depends entirely on that token's own pools — often thin or nonexistent. **No onward route may exist.** | The pool currency as the primary outcome; onward conversion offered ONLY when a route is verified to exist, otherwise stated plainly as "no onward route found" |

Rules that follow:
- **One leg at a time, quoted separately.** The direct
  coin → pool-currency leg is one quote and one signature set.
  Any onward leg is a second quote and a second signature set,
  shown and approved separately — never silently chained.
- **The direct leg is always available** (it's the coin's own
  pool). The onward legs are best-effort and route-checked at
  quote time.
- **Pool keys are read, never assumed.** `/coin` returns
  `zora20Token.uniswapV4PoolKey` (`token0Address`,
  `token1Address`, `fee`, `tickSpacing`, `hookAddress`). Fee can
  be `8388608` (the dynamic-fee flag), not a standard fee —
  brute-forcing standard fees failed for exactly this reason in
  the past. The sell quote and the guard below both read the
  pool key from `/coin` first.

### 5.4 Quote guard (the safety rail)

Same 80% discipline as the agent's own trading rules:

1. Derive the slot0-implied value for the sell amount from the
   pool's `sqrtPriceX96` (poolId = keccak(poolKey); read via the
   codebase's proven extsload route — `getSlot0` reverts on
   `mainnet.base.org`, so the guard must use the extsload path,
   and must preserve the integer part of the price, never
   hardcode `"0."`).
2. Compare the `/quote` `amountOut` against the implied value.
3. **If the quote is below 80% of implied, STOP and warn** —
   show both numbers, name the likely cause (thin pool, stale
   quote, routing through a bad hop), and do not let the visitor
   sign. Same as the agent's rule: a quote far below implied
   value gets surfaced before selling, never executed quietly.
4. Slippage default 5%, matching buys; expected-out and
   minimum-out shown before signing, exactly like the buy panel's
   quote box.

### 5.5 Sell sizes and receipt

- Size picker: 25% / 50% / 75% / 100% of the on-chain balance,
  plus a custom token amount. 100% sells the whole on-chain
  balance — gas is paid in ETH separately, so no token reserve
  is needed.
- **Receipt = post-sell balance delta**, same as buys: read the
  pool-currency (or ETH) balance before and after, report what
  actually landed. Never report the quote as the outcome.
- Failure modes the UI must handle in words, not silence:
  quote fails (no liquidity / no route) · Permit2 approval
  missing (revert) · slippage exceeded (revert) · quote guard
  trips (blocked with both numbers shown) · wrong network ·
  insufficient ETH for gas.

### 5.6 What Phase 2 built (Fri 2026-12-11)

- `POST /api/sell-quote` (server route mirroring `/api/quote`).
- `components/SellPanel.tsx` logic inside `components/Portfolio.tsx`:
  amount picker → quote (+ guard check) → Permit2 approvals →
  swap → balance-delta receipt, with BuyPanel's phase discipline.
- `lib/sell.ts`: pool-key + slot0 guard reads, Permit2
  allowance checks, per-pairing route table.
- Portfolio row: the Sell button opens SellPanel. No sell note
  remains.

**Proven live Fri 2026-12-11 (read-only, no signing):** the
quoter returns Zora's own router `0x6ff5693b…` (selector
`0x24856bc3`), NOT the canonical Universal Router; its calldata
embeds the literal placeholder `REPLACE_WITH_PERMIT_SIGNATURE_`
— the client signs an EIP-712 Permit2 permit and splices the
real 65-byte signature in (the quoter's field is sized for 64
bytes; 64-byte signatures are rejected, so the splice expands
it to 65 with offset fixups, proven by eth_call simulation).
The permit signature REPLACES the on-chain `Permit2.approve`
step: a first-time seller needs only ERC20 approve(coin →
Permit2). The quoter needs lowercase addresses and is
transiently flaky (one retry). Onward conversion is a separate
explicit step, never silently chained; WETH unwraps 1:1.

## 6. New vs reused

| Piece | Status |
|---|---|
| Discovery (`/profileBalances`) | New, in `lib/portfolio.ts` |
| On-chain verification (`balanceOf`) | New code, proven pattern from BuyPanel |
| Pricing (`/coin` direct) | New code, same fields as `getCoinDetail` |
| ETH line | New code, same sources as `getBuyQuote` |
| Buy more | Reused — `BuyPanel` untouched |
| Wallet connect / switch / session | Reused — `useWallet` untouched |
| Art, formatting, panels, buttons | Reused — `ui.tsx` + `globals.css` |
| Sell quote route, SellPanel, guard | **Built Fri 2026-12-11, quote-proven read-only** — live phone test still pending |
| Shell tab wiring | **Done Fri 2026-12-11 (integration)** — Portfolio tab after Feed in `components/Shell.tsx` |

## 7. Integration — done Fri 2026-12-11

1. **`/portfolio` route is live already** — the page works
   today at `/portfolio` with its own minimal header.
2. **Shell tab — wired Fri 2026-12-11** (integration agent):
   `import { Portfolio } from "./Portfolio"`, tab union gained
   `"portfolio"`, nav entry `{ value: "portfolio", label: "Portfolio" }`
   after Feed, render `{tab === "portfolio" && <Portfolio />}`.
   Position after Feed: it is the second-most-used view for a
   connected visitor, and for an unconnected visitor it shows a
   connect prompt — no Neal-specific content.
3. **Test still open — Neal's live phone test:** connect a
   wallet with known holdings (the agent wallets are the
   reference: smart wallet holds DISCO/BAGS/KILL PROOF/PRAY, EOA
   holds PAD) and check the rows against on-chain `balanceOf`;
   confirm an empty wallet shows the empty state, and a
   rate-limit shows the yellow partial warning rather than a
   blank page. Then a real sell, signed by Neal on his phone,
   with the proceeds confirmed landed — that is the last gate
   before the sell path is called proven.

## 8. Open questions for Neal — all answered Fri 2026-12-11 ~09:31 EST

Neal approved the sell defaults by options-widget tap; the build
implements them exactly:

1. **Sell proceeds default:** ETH. ✅
2. **Onward conversion:** separate explicit step, never silently
   chained — a second sell with its own quote and signature. ✅
3. **Default sell size:** full balance (100% default; 25/50/75/100%
   buttons). ✅
4. **Sell caps:** same $0.10–$1,000 band as buys. ✅
5. **Slippage default:** 5%, like buys. ✅
6. **Quote-guard threshold:** 80% of slot0-implied value. ✅
7. **Which coins can be sold:** every held coin. ✅
8. **Referrer:** the agent smart wallet
   (`0xcc8f42fc616a08467216d26b74f66ace700f6684`) as trade
   referrer for sells, same as buys (0.04%). ✅
