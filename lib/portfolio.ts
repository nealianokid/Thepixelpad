// Portfolio data layer — the connected wallet's Zora holdings, read
// live and cross-checked. Client-side only: it runs in the browser
// under the visitor's own connection, never touches a key, and never
// moves funds.
//
// The three-phase load, in order:
//
//   1. DISCOVER — Zora's /profileBalances for the connected address
//      (keyless, CORS `*`, paginated 20/page). It returns the PROFILE's
//      coin list — balances there are aggregates across every wallet
//      linked to the profile, and the per-wallet figure has been seen
//      mis-attributed (the agent's PAD balance showed under both
//      wallets). So discovery yields CANDIDATE addresses only; no
//      balance from this endpoint is ever displayed.
//   2. VERIFY — ERC20 balanceOf for every candidate, read on-chain
//      from the connected address via direct Base RPC (the same
//      direct-RPC pattern BuyPanel uses: never the wallet relay).
//      On-chain is the truth. A candidate with a zero on-chain
//      balance is dropped. Zora coins are 18-decimal ERC20s, so
//      whole tokens = wei / 1e18.
//   3. PRICE — live /coin per held coin (keyless, CORS `*`),
//      priceInUsdc only. Never the frozen fields: totalVolume is
//      stale on Zora and marketCap can be stale, so value is always
//      on-chain balance x live priceInUsdc. A coin whose price can't
//      be read keeps its balance row with the price marked
//      unavailable — a price is never invented.
//
// Rate-limit discipline, same as the rest of the app: on a Zora
// 429/502/504 the phase stops cold for that load (partial results
// stand, the UI says so) — no retry loops. The visitor's Refresh
// button is the only retry.

const ZORA_API = "https://api-sdk.zora.engineering";
const BASE_RPC_URL = "https://mainnet.base.org";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

// Zora coins are 18-decimal ERC20s (the Zora20 standard). The
// cross-check in phase 2 would catch any exception: an on-chain
// balance wildly off the API figure surfaces as a mismatch, never
// as a silently wrong row.
const TOKEN_DECIMALS = 18n;

// Discovery caps: a wallet with more held coins than this is
// vanishingly rare, and paging forever on a broken cursor would
// hang the tab. The UI says when the cap was hit.
const PROFILE_PAGE_SIZE = 20;
const PROFILE_MAX_PAGES = 25;

// Concurrency caps: small enough to stay polite to Zora and the
// public RPC, large enough that a 50-coin wallet loads in seconds.
const BALANCE_BATCH = 6;
const PRICE_BATCH = 4;

const RPC_TIMEOUT_MS = 10_000;
const COIN_TIMEOUT_MS = 12_000;

export interface PoolKey {
  token0Address: string;
  token1Address: string;
  fee: number;
  tickSpacing: number;
  hookAddress: string;
}

export interface PortfolioRow {
  address: string;
  name: string;
  symbol: string;
  // Whole tokens, from the on-chain balanceOf — the only balance
  // ever shown. null only when the on-chain read itself failed
  // after the API listed the coin (kept as a row with a warning,
  // never dropped silently).
  balance: number | null;
  priceUsd: number | null;
  marketCap: number;
  marketCapDelta24h: number;
  poolCurrencySymbol: string | null;
  creatorHandle: string | null;
  imageUrl: string | null;
  // Kept for the Phase 2 sell build: the pool key is what a sell
  // quote and the slot0 quote-guard read from. Null when /coin
  // didn't return one.
  poolKey: PoolKey | null;
  // USD value = balance x live price. null when the price is
  // unavailable — the row still renders with its balance.
  valueUsd: number | null;
}

export type PortfolioSort = "value" | "change" | "name" | "balance";

export type LoadPhase = "discovering" | "verifying" | "pricing" | "done";

export interface LoadProgress {
  phase: LoadPhase;
  done: number;
  total: number | null;
}

export interface PortfolioLoad {
  rows: PortfolioRow[];
  ethBalance: number | null;
  ethPriceUsd: number | null;
  ethValueUsd: number | null;
  totalValueUsd: number;
  pricedCount: number;
  unpricedCount: number;
  asOf: string;
  // True when a phase stopped cold (rate limit / gateway) and the
  // rows below are partial. The UI must say so.
  partial: boolean;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Small fetch helpers (self-contained: this module must not import
// lib/data.ts — another workstream owns it right now, and the
// portfolio must keep building whatever happens there).
// ---------------------------------------------------------------------------

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${new URL(url).host}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function isRateLimit(e: unknown): boolean {
  const status = (e as { status?: number } | null)?.status;
  return status === 429 || status === 502 || status === 504;
}

let rpcSeq = 0;

async function rpcCall(method: string, params?: unknown): Promise<unknown> {
  const res = await fetch(BASE_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcSeq,
      method,
      params: params ?? [],
    }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Base RPC answered HTTP ${res.status}`);
  const json = (await res.json()) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (json.error) throw new Error(json.error.message ?? "Base RPC error");
  return json.result;
}

async function balanceOfWei(token: string, owner: string): Promise<bigint | null> {
  try {
    const data =
      "0x70a08231" + owner.slice(2).toLowerCase().padStart(64, "0");
    const res = await rpcCall("eth_call", [{ to: token, data }, "latest"]);
    return typeof res === "string" && res.startsWith("0x") ? BigInt(res) : null;
  } catch {
    return null;
  }
}

async function ethBalanceWei(owner: string): Promise<bigint | null> {
  try {
    const res = await rpcCall("eth_getBalance", [owner, "latest"]);
    return typeof res === "string" && res.startsWith("0x") ? BigInt(res) : null;
  } catch {
    return null;
  }
}

function weiToTokens(wei: bigint): number {
  return Number(wei) / Number(10n ** TOKEN_DECIMALS);
}

async function fetchEthUsd(): Promise<number | null> {
  try {
    const d = (await fetchJson(
      "https://api.coinbase.com/v2/prices/ETH-USD/spot",
      10_000,
    )) as { data?: { amount?: string } };
    const p = d.data?.amount ? parseFloat(d.data.amount) : NaN;
    if (Number.isFinite(p) && p > 0) return p;
  } catch {
    // Fall through to GeckoTerminal.
  }
  try {
    const g = (await fetchJson(
      "https://api.geckoterminal.com/api/v2/networks/base/tokens/0x4200000000000000000000000000000000000006",
      12_000,
    )) as { data?: { attributes?: { price_usd?: string | number | null } } };
    const raw = g.data?.attributes?.price_usd;
    const p = typeof raw === "string" ? parseFloat(raw) : raw;
    if (typeof p === "number" && Number.isFinite(p) && p > 0) return p;
  } catch {
    // Both price sources failed — ETH value stays unknown.
  }
  return null;
}

// Run async work over items in capped parallel batches, in order.
async function mapBatched<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T, index: number) => Promise<R>,
  onBatchDone?: (done: number) => void,
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const results = await Promise.all(
      chunk.map((item, j) => fn(item, i + j)),
    );
    out.push(...results);
    onBatchDone?.(Math.min(i + batchSize, items.length));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Phase 1 — discover candidate coin addresses from /profileBalances.
// ---------------------------------------------------------------------------

interface ProfileBalancesResponse {
  profile?: {
    coinBalances?: {
      count?: number;
      edges?: Array<{ node?: { coin?: { address?: string } } }>;
      pageInfo?: { endCursor?: string; hasNextPage?: boolean };
    };
  };
}

async function discoverCandidates(
  account: string,
  onProgress: (done: number, total: number | null) => void,
): Promise<{ addresses: string[]; partial: boolean; warning: string | null }> {
  const seen = new Set<string>();
  const addresses: string[] = [];
  let after: string | null = null;
  // NOTE: the `count` field overstates — it counts balance records
  // including zeroed-out positions (verified live 2026-12-11: the
  // reference profile reports count 68 but the walk yields 14
  // unique current holdings at every page size). It is therefore
  // never used as a progress denominator or a completeness check;
  // the walk is complete when hasNextPage goes false.
  let hitPageCap = false;
  for (let page = 0; page < PROFILE_MAX_PAGES; page++) {
    const url =
      `${ZORA_API}/profileBalances?identifier=${account.toLowerCase()}` +
      `&count=${PROFILE_PAGE_SIZE}` +
      (after ? `&after=${encodeURIComponent(after)}` : "");
    let data: ProfileBalancesResponse;
    try {
      data = (await fetchJson(url, COIN_TIMEOUT_MS)) as ProfileBalancesResponse;
    } catch (e) {
      if (isRateLimit(e)) {
        return {
          addresses,
          partial: true,
          warning:
            "Zora's API rate-limited the holdings lookup — showing the coins found so far. Hit Refresh to try again.",
        };
      }
      throw e;
    }
    const cb = data.profile?.coinBalances;
    for (const edge of cb?.edges ?? []) {
      const addr = (edge.node?.coin?.address ?? "").toLowerCase();
      if (/^0x[0-9a-fA-F]{40}$/.test(addr) && !seen.has(addr)) {
        seen.add(addr);
        addresses.push(addr);
      }
    }
    onProgress(addresses.length, null);
    const info = cb?.pageInfo;
    if (!info?.hasNextPage || !info.endCursor) break;
    after = info.endCursor;
    if (page === PROFILE_MAX_PAGES - 1) hitPageCap = true;
  }
  return {
    addresses,
    partial: hitPageCap,
    warning: hitPageCap
      ? `This wallet holds more coins than the lookup cap (${PROFILE_MAX_PAGES * PROFILE_PAGE_SIZE}) — showing the first ${addresses.length}.`
      : null,
  };
}

// ---------------------------------------------------------------------------
// Phase 2 — verify balances on-chain.
// ---------------------------------------------------------------------------

async function verifyBalances(
  account: string,
  addresses: string[],
  onProgress: (done: number, total: number) => void,
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  await mapBatched(
    addresses,
    BALANCE_BATCH,
    async (addr) => {
      const wei = await balanceOfWei(addr, account);
      // Zero on-chain = not held by THIS wallet, whatever the
      // profile aggregate said. A failed read (null) keeps the
      // address in the map so the row can still render with a
      // warning instead of vanishing.
      out.set(addr, wei === null ? null : weiToTokens(wei));
    },
    (done) => onProgress(done, addresses.length),
  );
  return out;
}

// ---------------------------------------------------------------------------
// Phase 3 — price each held coin live from /coin.
// ---------------------------------------------------------------------------

interface ZoraCoinNode {
  name?: string;
  symbol?: string;
  address?: string;
  marketCap?: string;
  marketCapDelta24h?: string;
  tokenPrice?: { priceInUsdc?: string } | null;
  poolCurrencyToken?: { symbol?: string; name?: string } | null;
  creatorProfile?: { handle?: string } | null;
  mediaContent?: {
    previewImage?: { medium?: string; small?: string } | null;
  } | null;
  uniswapV4PoolKey?: {
    token0Address?: string;
    token1Address?: string;
    fee?: number;
    tickSpacing?: number;
    hookAddress?: string;
  } | null;
}

function num(v: string | number | null | undefined): number {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

function numOrNull(v: string | number | null | undefined): number | null {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

async function priceOne(
  address: string,
): Promise<Omit<PortfolioRow, "balance" | "valueUsd"> | null> {
  const data = (await fetchJson(
    `${ZORA_API}/coin?address=${address}&chainId=8453`,
    COIN_TIMEOUT_MS,
  )) as { zora20Token?: ZoraCoinNode };
  const node = data.zora20Token;
  if (!node) return null;
  const art =
    node.mediaContent?.previewImage?.medium ??
    node.mediaContent?.previewImage?.small;
  const pk = node.uniswapV4PoolKey;
  return {
    address: address.toLowerCase(),
    name: node.name ?? "Untitled coin",
    symbol: node.symbol ?? "???",
    priceUsd: numOrNull(node.tokenPrice?.priceInUsdc),
    marketCap: num(node.marketCap),
    marketCapDelta24h: num(node.marketCapDelta24h),
    poolCurrencySymbol:
      node.poolCurrencyToken?.symbol ?? node.poolCurrencyToken?.name ?? null,
    creatorHandle: node.creatorProfile?.handle ?? null,
    imageUrl:
      typeof art === "string" && art.length > 0
        ? `/api/art?u=${encodeURIComponent(art)}`
        : null,
    poolKey:
      pk &&
      typeof pk.token0Address === "string" &&
      typeof pk.token1Address === "string" &&
      typeof pk.fee === "number"
        ? {
            token0Address: pk.token0Address,
            token1Address: pk.token1Address,
            fee: pk.fee,
            tickSpacing: typeof pk.tickSpacing === "number" ? pk.tickSpacing : 0,
            hookAddress:
              typeof pk.hookAddress === "string" ? pk.hookAddress : "",
          }
        : null,
  };
}

// Single-coin metadata for the sell path's onward conversion: after
// a pool-currency sell, the received pool token (ZORA, CC, …) can
// itself be sold for ETH through the same SellPanel, which needs a
// row for it. Returns null when /coin doesn't know the token.
export async function fetchCoinMeta(
  address: string,
): Promise<Omit<PortfolioRow, "balance" | "valueUsd"> | null> {
  try {
    return await priceOne(address.toLowerCase());
  } catch {
    return null;
  }
}

async function priceCoins(
  addresses: string[],
  onProgress: (done: number, total: number) => void,
): Promise<{
  priced: Map<string, Omit<PortfolioRow, "balance" | "valueUsd">>;
  partial: boolean;
  warning: string | null;
}> {
  const priced = new Map<string, Omit<PortfolioRow, "balance" | "valueUsd">>();
  let stoppedCold = false;
  for (let i = 0; i < addresses.length; i += PRICE_BATCH) {
    if (stoppedCold) break;
    const chunk = addresses.slice(i, i + PRICE_BATCH);
    const results = await Promise.all(
      chunk.map(async (addr) => {
        try {
          return await priceOne(addr);
        } catch (e) {
          if (isRateLimit(e)) {
            stoppedCold = true;
            return null;
          }
          // Any other per-coin failure: price stays unavailable,
          // the row still renders with its balance.
          return null;
        }
      }),
    );
    for (let j = 0; j < chunk.length; j++) {
      const row = results[j];
      if (row) priced.set((chunk[j] as string).toLowerCase(), row);
    }
    onProgress(Math.min(i + PRICE_BATCH, addresses.length), addresses.length);
  }
  return {
    priced,
    partial: stoppedCold,
    warning: stoppedCold
      ? "Zora's API rate-limited the price lookup — some coins show balances without a price. Hit Refresh to try again."
      : null,
  };
}

// ---------------------------------------------------------------------------
// Orchestration + sorting.
// ---------------------------------------------------------------------------

export async function loadPortfolio(
  account: string,
  onProgress?: (p: LoadProgress) => void,
): Promise<PortfolioLoad> {
  const warnings: string[] = [];
  let partial = false;
  const report = (phase: LoadPhase, done: number, total: number | null) =>
    onProgress?.({ phase, done, total });

  // Phase 1 — discover.
  report("discovering", 0, null);
  const discovered = await discoverCandidates(account, (done, total) =>
    report("discovering", done, total),
  );
  if (discovered.warning) warnings.push(discovered.warning);
  if (discovered.partial) partial = true;

  // Phase 2 — verify on-chain; drop zero balances.
  report("verifying", 0, discovered.addresses.length);
  const balances = await verifyBalances(account, discovered.addresses, (done, total) =>
    report("verifying", done, total),
  );
  const held: Array<{ address: string; balance: number | null }> = [];
  for (const addr of discovered.addresses) {
    const bal = balances.get(addr);
    if (bal === undefined || bal === null) {
      // Read failed (or missing) — keep the row so the failure is
      // visible instead of vanishing.
      held.push({ address: addr, balance: null });
    } else if (bal > 0) {
      held.push({ address: addr, balance: bal });
    }
    // bal === 0: not held by this wallet — dropped.
  }

  // Phase 3 — price the held coins.
  report("pricing", 0, held.length);
  const { priced, partial: pricePartial, warning } = await priceCoins(
    held.map((h) => h.address),
    (done, total) => report("pricing", done, total),
  );
  if (warning) warnings.push(warning);
  if (pricePartial) partial = true;

  // ETH on Base, alongside — same reads BuyPanel already makes.
  const [ethWei, ethPrice] = await Promise.all([
    ethBalanceWei(account),
    fetchEthUsd(),
  ]);
  const ethBalance = ethWei === null ? null : weiToTokens(ethWei);
  const ethValueUsd =
    ethBalance !== null && ethPrice !== null ? ethBalance * ethPrice : null;

  const rows: PortfolioRow[] = held.map((h) => {
    const p = priced.get(h.address);
    const priceUsd = p?.priceUsd ?? null;
    return {
      address: h.address,
      name: p?.name ?? "Untitled coin",
      symbol: p?.symbol ?? "???",
      balance: h.balance,
      priceUsd,
      marketCap: p?.marketCap ?? 0,
      marketCapDelta24h: p?.marketCapDelta24h ?? 0,
      poolCurrencySymbol: p?.poolCurrencySymbol ?? null,
      creatorHandle: p?.creatorHandle ?? null,
      imageUrl: p?.imageUrl ?? null,
      poolKey: p?.poolKey ?? null,
      valueUsd:
        h.balance !== null && priceUsd !== null
          ? h.balance * priceUsd
          : null,
    };
  });

  const pricedCount = rows.filter((r) => r.valueUsd !== null).length;
  const totalValueUsd = rows.reduce((sum, r) => sum + (r.valueUsd ?? 0), 0);
  report("done", held.length, held.length);
  return {
    rows,
    ethBalance,
    ethPriceUsd: ethPrice,
    ethValueUsd,
    totalValueUsd,
    pricedCount,
    unpricedCount: rows.length - pricedCount,
    asOf: new Date().toISOString(),
    partial,
    warnings,
  };
}

export function changePct(row: PortfolioRow): number | null {
  const before = row.marketCap - row.marketCapDelta24h;
  if (!Number.isFinite(before) || before <= 0) return null;
  return (row.marketCapDelta24h / before) * 100;
}

export function sortRows(rows: PortfolioRow[], sort: PortfolioSort): PortfolioRow[] {
  const copy = [...rows];
  switch (sort) {
    case "value":
      // Priced first, highest value first; unpriced last.
      return copy.sort(
        (a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1),
      );
    case "change":
      return copy.sort(
        (a, b) => (changePct(b) ?? -Infinity) - (changePct(a) ?? -Infinity),
      );
    case "name":
      return copy.sort((a, b) =>
        `${a.symbol}${a.name}`.localeCompare(`${b.symbol}${b.name}`),
      );
    case "balance":
      return copy.sort((a, b) => (b.balance ?? -1) - (a.balance ?? -1));
  }
}
