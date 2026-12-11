# Live chart on the coin detail page (built, staged locally)

**Status:** Built Fri 2026-12-11, staged locally, **not pushed**.
Shows on the coin detail overlay and on the standalone
`/coin/<address>` page (both render the same `CoinDetail`
component). Build green (Next 15.1.9) — see §5.

## 1. What it shows

A price chart with the pump.fun feel — candles plus a recent-trades
rail — embedded on the coin detail page, between the stats grid and
the buy panel. Provider toggle (GeckoTerminal / Dexscreener) appears
when both have the pool; otherwise the one available chart shows
with no toggle. When neither provider has the pool, a graceful
panel says so and links to the coin on Zora — never a broken
iframe.

Pump.fun itself can't chart these coins (Solana-only; Pixelpad's
coins are Base Zora coins), so the chart is an embed from the
providers that do index them.

## 2. Providers and pool identity

- **Default: GeckoTerminal.** It indexes Zora V4 pools even for
  small coins — PAD's pool (0x90c3405a…, PAD/ZORA, $127.65
  reserve) renders on GeckoTerminal.
- **Alternate: Dexscreener.** It has the bigger coins (DISCO/CC
  pool 0x79583ec0…) but misses small ones (0 pairs for PAD).
- **Pool identity:** for Uniswap V4 the pool id IS the identifier
  both providers use (64-hex poolId). Derived as
  `keccak256(abi.encode(poolKey))` from the Zora `/coin`
  `uniswapV4PoolKey` — the existing `poolIdOf()` in `lib/sell.ts`
  (vendored keccak, verified against the PRAY poolId
  0x942fa178… and the PAD poolId 0x90c3405a…), not a re-derivation.
  `lib/data.ts` imports it; `lib/sell.ts` has zero imports, so
  there is no import cycle.

## 3. How a chart is resolved (server-side, in `getCoinDetail`)

1. The live `/coin` node yields `uniswapV4PoolKey` → `poolId`
   via `poolIdOf()`. No poolKey → no chart (graceful state).
2. Dexscreener: the existing pairs lookup
   (`/latest/dex/tokens/{address}`, top-liquidity Base pair)
   already runs for the detail stats. If a pair exists, its
   `pairAddress` becomes the Dexscreener embed URL. The API
   check is the gate — the embed URL alone would return HTTP 200
   even for an unknown pair (it serves the app shell), so HTTP
   status proves nothing.
3. GeckoTerminal: `GET /networks/base/pools/{poolId}` (60s
   cache, 12s timeout, best-effort). A 200 with a pool id means
   GT has the pool → embed URL. Any failure → no GT chart, never
   a thrown detail.
4. The detail response carries `poolId`,
   `chartGeckoterminalUrl`, `chartDexscreenerUrl` (nulls where a
   provider has nothing). The client only picks which URL to
   frame.

## 4. Embed URLs (verified live Fri 2026-12-11)

GeckoTerminal — official embed params from
about.geckoterminal.com/embed-charts (embed, info/swaps panels,
light chart off, chart type, resolution, background color):

```
https://www.geckoterminal.com/base/pools/{poolId}?embed=1&info=0&swaps=1&light_chart=0&chart_type=price&resolution=15m&bg_color=0b0a10
```

`swaps=1` keeps the recent-trades rail under the candles.
`bg_color=0b0a10` is the site's `--bg`. Verified: DISCO pool and
PAD pool both HTTP 200 with chart markup.

Dexscreener — standard embed params:

```
https://dexscreener.com/base/{pairAddress}?embed=1&theme=dark&trades=0&info=0
```

Verified: DISCO pair HTTP 200 with app markup. (PAD's URL also
returns 200, but the API says Dexscreener has no PAD pair — the
URL is never offered for PAD, which is exactly why the API check
is the gate.)

Styling: the iframe is 480px tall in a rounded, bordered frame
matching the site's panels; the page background behind it is the
site surface. Dark theme on both providers.

## 5. Files

| File | What it is |
|---|---|
| `lib/data.ts` (extended) | `ZoraNode` gains `uniswapV4PoolKey`; `DexPair` gains `pairAddress`; `CoinDetail` gains `poolId`, `chartGeckoterminalUrl`, `chartDexscreenerUrl`; `getCoinDetail` resolves the chart after the Dexscreener enrichment. Imports `poolIdOf` from `./sell` (no cycle — `sell.ts` imports nothing). |
| `components/Shell.tsx` (extended) | `CoinDetailData` gains the same three chart fields; new `CoinChart` component (provider toggle, iframe, graceful no-chart state); rendered in `CoinDetail` between the stats grid and the buy panel. |
| `CHART_SPEC.md` (this file) | This spec. |

No new route, no new dependency, no change to any other tab.

## 6. Verification (dev, Fri 2026-12-11)

- `npm run build` — exit 0.
- `GET /api/coin?address={DISCO}` — poolId
  `0x79583ec0b61b6c3a1c0f0f10b8c7bce848da63ffe842b396141b636760fc5798`,
  GeckoTerminal URL and Dexscreener URL both present.
- `GET /api/coin?address={PAD}` — poolId
  `0x90c3405a2b5bae3f5ddec8c87962a8f12abe479d4239a949053f29bb625dd52b`,
  GeckoTerminal URL present, Dexscreener URL null (correct —
  Dexscreener has no PAD pair).
- Embed URLs fetched directly: GT DISCO 200, GT PAD 200,
  Dexscreener DISCO 200 (see §4).
- `GET /coin/<DISCO>` page — HTTP 200.
- Pixel-level rendering was NOT verified in a live browser in
  this pass (subagent has no live-browser access) — the parent
  should eyeball one coin page on the phone before calling the
  chart done.

## 7. Open / known limits

- **The chart runs on the provider's page.** Pixelpad frames it;
  load time, candle data, and the trades rail are theirs. If
  GeckoTerminal or Dexscreener is slow or down, the frame is
  slow or empty — the page still works, the chart area just
  doesn't fill.
- **A brand-new pool may not be indexed yet.** The graceful
  state covers it; indexing usually follows the first trades.
- **The iframe is 480px fixed height.** The trades rail scrolls
  inside the frame. If Neal wants a taller chart on desktop,
  that's a one-line style change, not a data change.
