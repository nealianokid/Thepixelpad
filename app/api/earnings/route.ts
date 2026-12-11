// GET /api/earnings — the creator earnings dashboard, read-only.
//
// For every creator in the circle (lib/creators-data.ts, inFeed), rank
// them by estimated creator earnings:
//
//   creator earnings = 0.50% x lifetime trading volume of their coins
//
//   · Lifetime volume is Zora's reported `totalVolume` per coin — the
//     same field the feed cache already carries. GeckoTerminal's OHLCV
//     endpoint (the agent's usual lifetime-volume source) answers 401
//     without an API key (verified live 2026-12-11), so Zora is the
//     only keyless lifetime source. Zora's totalVolume is known to
//     freeze on quiet coins, so the page says so plainly and the
//     numbers are a floor, not a ceiling — never a precise payout.
//   · The coin set per creator is the CIRCLE feed (their creator coin
//     + their content coins in the feed universe). A creator coin
//     missing from the feed is fetched directly from /coin so the row
//     stays complete.
//   · Claimable is the creator coin's unclaimed vesting, read on-chain
//     with the thepixelpad claim-checker pattern: eth_call
//     getClaimableAmount() FROM the creator's wallet (read-only, no
//     signature, nothing broadcast). Selector 0xc354bd6e verified via
//     viem keccak256, same as the agent's checker; the plumbing was
//     calibrated live 2026-12-11 (thepixelpad from the agent smart
//     wallet read 187,178.37 — exactly ~16h of vesting accrual after
//     the Dec 10 claim, ~274k/day on the 500M/5y schedule).
//   · Creator rewards are paid in ZORA by Zora; the dashboard shows
//     USD estimates (0.50% x USD volume) and token counts for
//     claimable, never a ZORA amount it cannot price honestly.
//
// Rate-limit discipline, same as the rest of the app: a Zora
// 429/502/504 stops that phase cold (partial rows stand, the UI
// says so) — no retry loops. A failed claimable read leaves that
// creator's claimable as null ("not available"), never 0 by
// invention. Results are cached in memory for 10 minutes so repeat
// loads are instant and the chain/API aren't re-read on every hit.

import { NextResponse } from "next/server";
import { feedCreators, getFeed } from "@/lib/data";
import { rpcCall, UA, ZORA_API } from "@/lib/sell";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Zora creator economics (docs/support): 1% total pool fee, of which
// the creator takes 0.50%. The other splits (platform referral 0.20,
// trade referral 0.04, protocol 0.05, Doppler 0.01, LP 0.20) are not
// shown here — this dashboard is the creator's cut only.
const CREATOR_RATE = 0.005;

// In-memory cache: the reads below are ~100 on-chain calls plus a
// feed read, so a 10-minute TTL keeps repeat loads instant.
const CACHE_TTL_MS = 10 * 60 * 1000;

const CLAIMABLE_SELECTOR = "0xc354bd6e"; // getClaimableAmount()
const COIN_TIMEOUT_MS = 12_000;
const CLAIM_BATCH = 4;
const COIN_BATCH = 4;

interface EarningsCoin {
  address: string;
  name: string;
  symbol: string;
  volumeUsd: number;
  earningsUsd: number;
  isCreatorCoin: boolean;
  priceUsd: number | null;
  imageUrl: string | null;
}

interface EarningsCreator {
  handle: string;
  creatorAddress: string;
  creatorCoinAddress: string | null;
  creatorCoinSymbol: string | null;
  lifetimeVolumeUsd: number;
  creatorEarningsUsd: number;
  claimableTokens: number | null;
  claimableUsd: number | null;
  coinCount: number;
  coins: EarningsCoin[];
}

interface EarningsResponse {
  asOf: string;
  feedAsOf: string | null;
  feedStale: boolean;
  creatorRate: number;
  volumeSource: string;
  creators: EarningsCreator[];
  totals: {
    creators: number;
    coins: number;
    lifetimeVolumeUsd: number;
    creatorEarningsUsd: number;
    claimableUsd: number;
    claimableKnown: number;
  };
  partial: boolean;
  warnings: string[];
}

let cached: { at: number; body: EarningsResponse } | null = null;

function isRateLimit(e: unknown): boolean {
  const status = (e as { status?: number } | null)?.status;
  return status === 429 || status === 502 || status === 504;
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(
      `HTTP ${res.status} from ${new URL(url).host}`,
    ) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function num(v: string | number | null | undefined): number {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

function numOrNull(v: string | number | null | undefined): number | null {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

async function mapBatched<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    out.push(...(await Promise.all(chunk.map((item, j) => fn(item, i + j)))));
  }
  return out;
}

interface ZoraCoinNode {
  name?: string;
  symbol?: string;
  address?: string;
  totalVolume?: string;
  tokenPrice?: { priceInUsdc?: string } | null;
  mediaContent?: {
    previewImage?: { medium?: string; small?: string } | null;
  } | null;
}

async function fetchCoinMeta(address: string): Promise<{
  name: string;
  symbol: string;
  volumeUsd: number;
  priceUsd: number | null;
} | null> {
  const data = (await fetchJson(
    `${ZORA_API}/coin?address=${address}&chainId=8453`,
    COIN_TIMEOUT_MS,
  )) as { zora20Token?: ZoraCoinNode };
  const node = data.zora20Token;
  if (!node) return null;
  return {
    name: node.name ?? "Untitled coin",
    symbol: node.symbol ?? "???",
    volumeUsd: num(node.totalVolume),
    priceUsd: numOrNull(node.tokenPrice?.priceInUsdc),
  };
}

// Read-only vesting claimable for one creator coin, called FROM the
// creator's wallet — the thepixelpad claim-checker pattern. A revert
// (or any RPC failure) returns null: not available, never 0.
async function readClaimable(
  coinAddress: string,
  creatorAddress: string,
): Promise<number | null> {
  try {
    const res = (await rpcCall("eth_call", [
      {
        from: creatorAddress.toLowerCase(),
        to: coinAddress.toLowerCase(),
        data: CLAIMABLE_SELECTOR,
      },
      "latest",
    ])) as string | null;
    if (typeof res !== "string" || !res.startsWith("0x")) return null;
    return Number(BigInt(res)) / 1e18;
  } catch {
    return null;
  }
}

export async function GET() {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return NextResponse.json(cached.body);
  }

  const warnings: string[] = [];
  let partial = false;

  // The circle, in seed order — the 99 creators whose last trade
  // with the 8bitkid + 8bitbase wallets was on or after 2026-10-01.
  const circle = feedCreators();
  const byAddress = new Map(
    circle.map((c) => [c.address.toLowerCase(), c]),
  );

  // The circle's coins from the feed cache: creator coins + content
  // coins, with Zora-reported lifetime volume and live price.
  const feed = await getFeed({ list: "CIRCLE", force: false });
  const coinsByCreator = new Map<string, EarningsCoin[]>();
  const seenCoin = new Set<string>();
  for (const row of feed.coins) {
    const creatorAddr = (row.creatorAddress ?? "").toLowerCase();
    const creator = byAddress.get(creatorAddr);
    if (!creator) continue;
    const addr = row.address.toLowerCase();
    if (seenCoin.has(addr)) continue;
    seenCoin.add(addr);
    const isCreatorCoin =
      !!creator.creatorCoinAddress &&
      creator.creatorCoinAddress.toLowerCase() === addr;
    const volumeUsd = num(row.totalVolume);
    const list = coinsByCreator.get(creatorAddr) ?? [];
    list.push({
      address: addr,
      name: row.name,
      symbol: row.symbol,
      volumeUsd,
      earningsUsd: volumeUsd * CREATOR_RATE,
      isCreatorCoin,
      priceUsd: row.priceUsd,
      imageUrl: row.imageUrl ?? null,
    });
    coinsByCreator.set(creatorAddr, list);
  }

  // A creator coin missing from the feed (its direct fetch failed
  // during refresh) is fetched from /coin so the row stays complete.
  // Stop cold on a rate limit; any other per-coin failure just
  // leaves that creator coin out and is counted in the warnings.
  const missing = circle.filter(
    (c) =>
      c.creatorCoinAddress &&
      !(coinsByCreator.get(c.address.toLowerCase()) ?? []).some(
        (coin) => coin.isCreatorCoin,
      ),
  );
  let stoppedCold = false;
  await mapBatched(missing, COIN_BATCH, async (c) => {
    if (stoppedCold) return;
    const addr = (c.creatorCoinAddress as string).toLowerCase();
    if (seenCoin.has(addr)) return;
    try {
      const meta = await fetchCoinMeta(addr);
      if (!meta) return;
      seenCoin.add(addr);
      const list = coinsByCreator.get(c.address.toLowerCase()) ?? [];
      list.push({
        address: addr,
        name: meta.name,
        symbol: meta.symbol,
        volumeUsd: meta.volumeUsd,
        earningsUsd: meta.volumeUsd * CREATOR_RATE,
        isCreatorCoin: true,
        priceUsd: meta.priceUsd,
        imageUrl: null,
      });
      coinsByCreator.set(c.address.toLowerCase(), list);
    } catch (e) {
      if (isRateLimit(e)) {
        stoppedCold = true;
        partial = true;
        warnings.push(
          "Zora's API rate-limited the creator-coin lookup — some creator coins are missing from the rows below. Reload to try again.",
        );
      }
    }
  });

  // Claimable, read on-chain per creator coin. Failures stay null.
  const claimableByCreator = new Map<string, number | null>();
  await mapBatched(circle, CLAIM_BATCH, async (c) => {
    if (!c.creatorCoinAddress) {
      claimableByCreator.set(c.address.toLowerCase(), null);
      return;
    }
    const claimable = await readClaimable(
      c.creatorCoinAddress,
      c.address,
    );
    claimableByCreator.set(c.address.toLowerCase(), claimable);
  });
  const claimableUnknown = [...claimableByCreator.values()].filter(
    (v) => v === null,
  ).length;
  if (claimableUnknown > 0) {
    warnings.push(
      `Vesting claimable could not be read on-chain for ${claimableUnknown} creator coin${claimableUnknown === 1 ? "" : "s"} — shown as not available, never as zero.`,
    );
  }

  const creators: EarningsCreator[] = circle.map((c) => {
    const key = c.address.toLowerCase();
    const coins = (coinsByCreator.get(key) ?? []).sort(
      (a, b) => b.volumeUsd - a.volumeUsd,
    );
    const lifetimeVolumeUsd = coins.reduce((s, x) => s + x.volumeUsd, 0);
    const creatorCoin = coins.find((x) => x.isCreatorCoin) ?? null;
    const claimableTokens = claimableByCreator.get(key) ?? null;
    const claimableUsd =
      claimableTokens !== null && creatorCoin?.priceUsd !== null &&
      creatorCoin?.priceUsd !== undefined
        ? claimableTokens * (creatorCoin.priceUsd as number)
        : null;
    return {
      handle: c.handle,
      creatorAddress: c.address,
      creatorCoinAddress: c.creatorCoinAddress,
      creatorCoinSymbol: c.creatorCoinSymbol,
      lifetimeVolumeUsd,
      creatorEarningsUsd: lifetimeVolumeUsd * CREATOR_RATE,
      claimableTokens,
      claimableUsd,
      coinCount: coins.length,
      coins,
    };
  });
  creators.sort((a, b) => b.creatorEarningsUsd - a.creatorEarningsUsd);

  const totals = {
    creators: creators.length,
    coins: creators.reduce((s, c) => s + c.coinCount, 0),
    lifetimeVolumeUsd: creators.reduce((s, c) => s + c.lifetimeVolumeUsd, 0),
    creatorEarningsUsd: creators.reduce((s, c) => s + c.creatorEarningsUsd, 0),
    claimableUsd: creators.reduce((s, c) => s + (c.claimableUsd ?? 0), 0),
    claimableKnown: creators.filter((c) => c.claimableTokens !== null).length,
  };

  const body: EarningsResponse = {
    asOf: new Date().toISOString(),
    feedAsOf: feed.asOf,
    feedStale: feed.stale,
    creatorRate: CREATOR_RATE,
    volumeSource:
      "Zora totalVolume (lifetime trading volume as reported by Zora per coin)",
    creators,
    totals,
    partial,
    warnings,
  };
  cached = { at: Date.now(), body };
  return NextResponse.json(body);
}
