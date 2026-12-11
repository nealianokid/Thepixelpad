"use client";

// Pixelpad — a Zora coin launchpad on Base, presented as a quiet,
// editorial dark room: serif display type, hairline rules, measured
// numbers, honest live/planned status labels, and the pixel rocket
// kept as the mark (pixel type survives only as seasoning).
//
// Shell: header (rocket + wordmark + chain readout) and a mono ticker,
// then four tabs. The Feed leads with New Drops over the live Zora
// cache; Top Volume and Top Gainers rank the same public universe,
// My Circle is the curated 99-creator view (personalization is a
// later layer — a visitor will be able to shape their own circle),
// and the Archive browses the full 1,575-creator list behind it.
// Launch prepares deploy packs for the team's pipeline, Guide
// explains the mechanics. Coin detail opens as an overlay and
// carries the on-site buy panel.

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BuyPanel } from "./BuyPanel";
import { GuideView, LaunchView } from "./LaunchGuide";
import { Portfolio } from "./Portfolio";
import { EarningsDashboard } from "./EarningsDashboard";
import { ActivityFeed } from "./ActivityFeed";
import { WalletButton } from "./Wallet";

// Logo served from Zora's CDN (same rocket as the PAD coin image) until
// public/pixelpad-profile.webp can be uploaded to the repo (binary files
// can't go through the snapshot push route).
const pixelpadProfile =
  "https://scontent-iad4-1.choicecdn.com/-/rs:fit:600:600/f:best/aHR0cHM6Ly9tYWdpYy5kZWNlbnRyYWxpemVkLWNvbnRlbnQuY29tL2lwZnMvYmFmeWJlaWFub3h0MjJiMmh1NGx1bWE3c25sYW1rdmpuc282ZWltZmtlamUyeHZ4ZzVlcG80MjdoZWk=";

// ---------------------------------------------------------------------------
// API client: the standalone twin of the hosted app's server actions,
// served by this project's own route handlers under app/api/*.
// ---------------------------------------------------------------------------

export interface Coin {
  address: string;
  name: string;
  symbol: string;
  description: string;
  creatorAddress: string;
  creatorHandle: string | null;
  marketCap: number;
  marketCapDelta24h: number;
  volume24h: number;
  totalVolume: number;
  uniqueHolders: number;
  priceUsd: number | null;
  poolCurrencySymbol: string | null;
  createdAt: string | null;
  imageUrl: string | null;
  rank: number;
}

export interface Creator {
  handle: string;
  address: string;
  creatorCoinAddress: string | null;
  creatorCoinSymbol: string | null;
  trades: number;
  buys: number;
  sells: number;
  volumeUsd: number;
  lastTrade: string | null;
  stillHoldsCreatorCoin: boolean;
  stillHoldsAnyCoin: boolean;
  heldCoinCount: number;
  contentCoinCount: number;
  inFeed: boolean;
}

export interface CoinDetailData extends Coin {
  liquidityUsd: number | null;
  buys24h: number | null;
  sells24h: number | null;
  priceChange1h: number | null;
  priceChange6h: number | null;
  priceChange24h: number | null;
  zoraUrl: string;
  dexUrl: string | null;
  basescanUrl: string;
  liveError: string | null;
  poolId: string | null;
  chartGeckoterminalUrl: string | null;
  chartDexscreenerUrl: string | null;
}

interface FeedResponse {
  coins: Coin[];
  asOf: string | null;
  error: string | null;
  stale: boolean;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!res.ok || !data) {
    throw new Error(data?.error ?? `Request failed (HTTP ${res.status}).`);
  }
  return data;
}

const feedApi = {
  getFeed: (list: string) =>
    apiJson<FeedResponse>(`/api/feed?list=${encodeURIComponent(list)}`),
  refreshFeed: () =>
    apiJson<{ ok: boolean; coinCount: number; refreshedAt: string; error: string | null }>(
      "/api/feed",
      { method: "POST" },
    ),
  getCreators: (args: { query: string; scope: string; offset: number; limit: number }) =>
    apiJson<{ creators: Creator[]; total: number; feedCount: number }>(
      `/api/creators?query=${encodeURIComponent(args.query)}&scope=${args.scope}&offset=${args.offset}&limit=${args.limit}`,
    ),
  getCoin: (address: string) =>
    apiJson<CoinDetailData>(`/api/coin?address=${encodeURIComponent(address)}`),
};
import {
CoinArt,
Stat,
deltaPct,
fmtDelta,
fmtInt,
fmtPrice,
fmtUsd,
shortAddr,
timeAgo,
} from "./ui";

// Feed lists, public discovery first. My Circle is the curated
// 99-creator view — an optional, named view a visitor can later
// make their own; it is not the site's default voice.
type FeedList =
  | "NEW"
  | "TOP_VOLUME_24H"
  | "TOP_GAINERS"
  | "CIRCLE"
  | "PIXELPAD"
  | "HOUSE";

const FEED_TABS: Array<{ value: FeedList; label: string }> = [
  { value: "NEW", label: "New drops" },
  { value: "TOP_VOLUME_24H", label: "Top volume" },
  { value: "TOP_GAINERS", label: "Top gainers" },
  { value: "CIRCLE", label: "My Circle" },
  { value: "PIXELPAD", label: "Pixelpad launches" },
];

const FEED_SORT_LABEL: Record<FeedList, string> = {
  NEW: "Sorted · newest first",
  TOP_VOLUME_24H: "Sorted · most 24h volume first",
  TOP_GAINERS: "Sorted · biggest 24h gain first",
  CIRCLE: "Sorted · curator's order",
  PIXELPAD: "Sorted · launch order",
  HOUSE: "Sorted · newest first",
};

const HOUSE_NOTES: Record<string, string> = {
  "0x624905890049be779890a9c2ecee8581dd4f1c43":
    "Pixelpad (PAD) — the launchpad's own promo coin, ZORA-paired, launched Dec 2026",
  "0x4e98960aef8303acbc4354cfa036bc9db6393d8f":
    "FUNNY MONEY (BAGS) — WETH-backed, launched Nov 27, 2026",
  "0x389e6b5863ff5980c7e8bc79f541ab26993a1ec1":
    "8BITKID content coin — paired to $8bitkid CC, launched Dec 4, 2026",
  "0x76230ae5625b54f00c93e803ea8d8a987b5a7dc9":
    "$8bitkid — creator coin, ZORA-paired",
};

// Ticking clock for the live readouts (header + feed status panel).
function useNow(stepMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), stepMs);
    return () => clearInterval(t);
  }, [stepMs]);
  return now;
}

function utcClock(now: number): string {
  return `${new Date(now).toISOString().slice(11, 19)} UTC`;
}

export function App() {
  return <Shell />;
}

function Shell() {
  const [tab, setTab] = useState<
    "feed" | "activity" | "portfolio" | "earnings" | "launch" | "archive" | "guide"
  >("feed");
  const [list, setList] = useState<FeedList>("NEW");
  const [openCoin, setOpenCoin] = useState<string | null>(null);
  const now = useNow();

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">

      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--bg)] pt-safe">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-5 py-5 sm:px-6">
          <div className="flex items-center gap-3.5">
            <img
              src={pixelpadProfile}
              alt="Pixelpad rocket logo"
              className="h-11 w-11 shrink-0 rounded-full object-cover sm:h-12 sm:w-12"
              style={{ border: "1px solid var(--border)" }}
            />
            <div>
              <div className="font-[family-name:var(--font-serif)] text-[26px] font-medium leading-none tracking-[0.01em]">
                Pixelpad
              </div>
              <p className="mt-1.5 text-[10px] font-medium uppercase tracking-[0.24em] text-[var(--dim)]">
                Zora coin launchpad · Base
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-2.5">
            <div className="text-right font-mono text-[10px] leading-relaxed text-[var(--dim)]">
              <div>
                BASE <span className="text-[var(--text)]">8453</span>
                <span className="text-[var(--green)]"> ● LIVE</span>
              </div>
              <div className="hidden sm:block">{utcClock(now)}</div>
            </div>
            <WalletButton />
          </div>
        </div>
        <Ticker />
        <nav
          className="mx-auto max-w-3xl px-5 pb-5 sm:px-6"
          aria-label="Pixelpad sections"
        >
          <div className="flex gap-6 border-b border-[var(--border)] sm:gap-8">
            {(
              [
                { value: "feed", label: "Feed" },
                { value: "activity", label: "Activity" },
                { value: "portfolio", label: "Portfolio" },
                { value: "earnings", label: "Earnings" },
                { value: "launch", label: "Launch" },
                { value: "archive", label: "Archive" },
                { value: "guide", label: "Guide" },
              ] as const
            ).map((t) => (
              <button
                key={t.value}
                type="button"
                aria-pressed={tab === t.value}
                onClick={() => setTab(t.value)}
                className="-mb-px pb-3 text-sm"
                style={{
                  borderBottom:
                    tab === t.value
                      ? "1px solid var(--accent)"
                      : "1px solid transparent",
                  color: tab === t.value ? "var(--text)" : "var(--dim)",
                  fontWeight: tab === t.value ? 600 : 400,
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        </nav>
      </header>

      <main className="mx-auto max-w-3xl px-5 pb-24 pt-10 sm:px-6">
        {tab === "feed" && (
          <FeedView list={list} setList={setList} onOpen={setOpenCoin} />
        )}
        {tab === "activity" && <ActivityFeed onOpen={setOpenCoin} />}
        {tab === "portfolio" && <Portfolio />}
        {tab === "earnings" && <EarningsDashboard />}
        {tab === "launch" && <LaunchView />}
        {tab === "archive" && <ArchiveView onOpen={setOpenCoin} />}
        {tab === "guide" && <GuideView />}
      </main>

      {openCoin && (
        <CoinDetail address={openCoin} onClose={() => setOpenCoin(null)} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Ticker: newest coins scrolling under the header, mono readout style
// ---------------------------------------------------------------------------

function Ticker() {
  const feed = useQuery({
    queryKey: ["feed", "NEW"],
    queryFn: () => feedApi.getFeed("NEW"),
    staleTime: 60_000,
  });
  const coins = feed.data?.coins.slice(0, 14) ?? [];
  if (coins.length === 0) return null;
  const items = [...coins, ...coins];
  return (
    <div
      className="overflow-hidden border-t border-[var(--border)] bg-[var(--ink)] py-1.5"
      aria-label="Latest coins on Zora"
    >
      <div className="px-marquee-track flex w-max items-center gap-10 pr-10">
        {items.map((c, i) => (
          <span
            key={`${c.address}-${i}`}
            aria-hidden={i >= coins.length}
            className="flex items-baseline gap-2 whitespace-nowrap font-mono text-[11px]"
          >
            <span className="font-[family-name:var(--font-serif)] text-[13px] italic text-[var(--text)]">
              {c.symbol}
            </span>
            <span className="text-[var(--dim)]">{fmtUsd(c.marketCap)}</span>
            <span
              style={{
                color:
                  c.marketCapDelta24h >= 0 ? "var(--green)" : "var(--red)",
              }}
            >
              {fmtDelta(deltaPct(c.marketCap, c.marketCapDelta24h))}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

function Readout({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
        {label}
      </div>
      <div className="mt-1 text-[13px] text-[var(--text)]">{value}</div>
    </div>
  );
}

function FeedView({
  list,
  setList,
  onOpen,
}: {
  list: FeedList;
  setList: (l: FeedList) => void;
  onOpen: (address: string) => void;
}) {
  const queryClient = useQueryClient();
  const now = useNow();
  const feed = useQuery({
    queryKey: ["feed", list],
    queryFn: () => feedApi.getFeed(list === "HOUSE" ? "NEW" : list),
  });
  const house = useQuery({
    queryKey: ["feed", "HOUSE"],
    queryFn: () => feedApi.getFeed("HOUSE"),
  });
  const refresh = useMutation({
    mutationFn: async () => feedApi.refreshFeed(),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["feed"] });
    },
  });

  // Background refresh: getFeed serves the cache immediately and flags
  // it stale when it's old — fire the real refresh behind the scenes
  // (once per cache timestamp, so a failed refresh doesn't loop) and
  // let the invalidation above swap the fresh numbers in when it
  // lands. The cached feed stays on screen the whole time.
  const bgRefreshFor = useRef<string | null>(null);
  const fireRefresh = refresh.mutate;
  const refreshPending = refresh.isPending;
  useEffect(() => {
    if (!feed.data?.stale) return;
    const stamp = feed.data.asOf ?? "never";
    if (bgRefreshFor.current === stamp || refreshPending) return;
    bgRefreshFor.current = stamp;
    fireRefresh();
  }, [feed.data?.stale, feed.data?.asOf, fireRefresh, refreshPending]);

  // Hard timeout on the loading state: if the first paint hasn't
  // produced data in 15 seconds, stop pretending it's about to and
  // offer a retry — the page can never sit on "LOADING COINS…"
  // indefinitely again.
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  useEffect(() => {
    if (!feed.isPending) {
      setLoadTimedOut(false);
      return;
    }
    const t = setTimeout(() => setLoadTimedOut(true), 15_000);
    return () => clearTimeout(t);
  }, [feed.isPending]);

  const stateLabel = refresh.isPending
    ? "REFRESHING…"
    : feed.data?.stale
      ? "STALE — REFRESH QUEUED"
      : "CURRENT";

  return (
    <div className="space-y-12">
      {/* System readout */}
      <section aria-label="Feed status">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-baseline gap-3">
            <span className="tag">Feed</span>
            <span className="text-[11px] uppercase tracking-[0.18em] text-[var(--dim)]">
              System readout
            </span>
          </div>
          <button
            type="button"
            onClick={() => refresh.mutate()}
            disabled={refresh.isPending}
            className="btn-ghost px-4 py-1.5 text-xs disabled:opacity-60"
          >
            {refresh.isPending ? "Loading…" : "Refresh"}
          </button>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 font-mono sm:grid-cols-3">
          <Readout label="Network" value="Base · chain 8453" />
          <Readout label="Source" value="Zora API · live" />
          <Readout label="Read at" value={utcClock(now)} />
          <Readout
            label="Data as of"
            value={
              feed.data?.asOf
                ? new Date(feed.data.asOf).toLocaleString("en-US", {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })
                : "—"
            }
          />
          <Readout
            label="Coins shown"
            value={feed.data ? String(feed.data.coins.length) : "—"}
          />
          <Readout label="State" value={stateLabel} />
        </div>
        {feed.data?.error && (
          <p className="mt-3 font-mono text-[11px] leading-relaxed text-[var(--yellow)]">
            last refresh hit a snag: {feed.data.error}
          </p>
        )}
        {refresh.data && !refresh.data.ok && (
          <p role="alert" className="mt-2 text-sm text-[var(--red)]">
            Refresh failed: {refresh.data.error ?? "unknown error"} —
            showing the cached feed.
          </p>
        )}
      </section>

      {/* List switch */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Feed lists">
          {FEED_TABS.map((t) => (
            <button
              key={t.value}
              type="button"
              aria-pressed={list === t.value}
              onClick={() => setList(t.value)}
              className="px-chip px-4 py-2 text-[13px]"
              style={
                list === t.value
                  ? {
                      borderColor: "var(--accent)",
                      color: "var(--text)",
                      background: "var(--surface-alt)",
                      fontWeight: 600,
                    }
                  : { color: "var(--dim)" }
              }
            >
              {t.label}
            </button>
          ))}
        </div>
        <span className="ml-auto text-[11px] uppercase tracking-[0.18em] text-[var(--dim)]">
          {FEED_SORT_LABEL[list]}
        </span>
      </div>

      {list === "CIRCLE" && (
        <p className="-mt-6 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          My Circle — a hand-picked set of 99 creators, curated for
          this launchpad, and built so you can make it your own
          later. The other 1,474 creators from the full history stay
          in the Archive; they don't refill this feed.
        </p>
      )}

      {feed.isPending && !loadTimedOut && (
        <div className="py-10 text-center">
          <p className="font-[family-name:var(--font-serif)] text-xl italic text-[var(--dim)]">
            Loading coins<span className="px-blink">…</span>
          </p>
          <p className="mt-2 text-sm text-[var(--dim)]">
            Pulling the latest launches from Zora.
          </p>
        </div>
      )}

      {feed.isPending && loadTimedOut && (
        <div className="panel p-6 text-center sm:p-8">
          <p className="font-[family-name:var(--font-serif)] text-xl italic text-[var(--yellow)]">
            Still loading…
          </p>
          <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[var(--dim)]">
            This is taking longer than it should — the feed usually
            answers in a couple of seconds. Your connection or Zora's
            API may be stalled.
          </p>
          <button
            type="button"
            className="btn-accent mt-5 px-5 py-2.5 text-sm"
            onClick={() => {
              setLoadTimedOut(false);
              void feed.refetch();
            }}
          >
            Try again
          </button>
        </div>
      )}

      {feed.error && (
        <div className="panel p-6 sm:p-8">
          <p className="text-sm text-[var(--red)]">
            The feed couldn't load: {String(feed.error)}
          </p>
          <button
            type="button"
            className="btn-accent mt-4 px-5 py-2.5 text-sm"
            onClick={() => void feed.refetch()}
          >
            Try again
          </button>
        </div>
      )}

      {feed.data && feed.data.coins.length === 0 && (
        <div className="panel p-6 sm:p-8">
          <p className="text-sm leading-relaxed text-[var(--dim)]">
            {list === "PIXELPAD"
              ? "No Pixelpad launches yet. Build a pack on the Launch tab, deploy it through the pipeline, then link the contract — it lands here with live stats."
              : list === "CIRCLE"
                ? refresh.isPending
                  ? "My Circle's coins are loading — the refresh is fetching the circle's coins from Zora now."
                  : "No circle coins cached yet. Hit refresh to pull them from Zora."
                : refresh.isPending
                  ? "Nothing cached yet — the first refresh is running now, coins land here in a moment."
                  : "Nothing in this list right now. Hit refresh to pull the latest from Zora."}
          </p>
        </div>
      )}

      <div>
        {feed.data?.coins.map((c, i) => (
          <div
            key={c.address}
            style={
              i > 0 ? { borderTop: "1px solid var(--border)" } : undefined
            }
          >
            <CoinRow coin={c} onOpen={onOpen} />
          </div>
        ))}
      </div>

      {/* Featured — coins launched through the pad */}
      {house.data && house.data.coins.length > 0 && (
        <section className="pt-4">
          <div className="flex items-baseline gap-3">
            <span className="tag">Featured</span>
            <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
              From the launchpad
            </h2>
            <span className="status-live">● Live</span>
          </div>
          <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
            Coins launched through this same deploy pipeline — live
            stats, no promises.
          </p>
          <div className="mt-4">
            {house.data.coins.map((c, i) => (
              <div
                key={c.address}
                style={
                  i > 0
                    ? { borderTop: "1px solid var(--border)" }
                    : undefined
                }
              >
                <CoinRow coin={c} onOpen={onOpen} />
                {HOUSE_NOTES[c.address] && (
                  <p className="-mt-2 pb-4 pl-1 font-mono text-[11px] leading-relaxed text-[var(--dim)]">
                    {HOUSE_NOTES[c.address]}
                  </p>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Archive: the full 1,575-creator list, browsable
// ---------------------------------------------------------------------------

const ARCHIVE_PAGE = 60;

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "—";
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function ArchiveView({ onOpen }: { onOpen: (address: string) => void }) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"all" | "feed">("all");
  const [shown, setShown] = useState(ARCHIVE_PAGE);

  // Debounce the search box into the query the server sees.
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(input.trim());
      setShown(ARCHIVE_PAGE);
    }, 300);
    return () => clearTimeout(t);
  }, [input]);

  const creators = useQuery({
    queryKey: ["creators", scope, query, shown],
    queryFn: () =>
      feedApi.getCreators({ query, scope, offset: 0, limit: shown }),
  });
  const data = creators.data;

  return (
    <div className="space-y-10">
      <section aria-label="Creator archive">
        <div className="flex items-baseline gap-3">
          <span className="tag">Archive</span>
          <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
            Every creator, ever traded
          </h2>
        </div>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          Every creator in the archive: 1,575 creators ranked by
          trading activity — 112,076 trades in the dataset, compiled
          Dec 9, 2026. The{" "}
          {data ? fmtInt(data.feedCount) : "99"} in My Circle are the
          ones active since Oct 1, 2026; the rest are history, kept
          here for browsing. Tap a creator with a coin to open it;
          anyone else links to their Zora profile.
        </p>

        <div className="mt-6 flex flex-wrap items-center gap-2">
          <div
            className="flex flex-wrap gap-2"
            role="group"
            aria-label="Archive scope"
          >
            {(
              [
                { value: "all", label: "All creators" },
                { value: "feed", label: "In My Circle" },
              ] as const
            ).map((t) => (
              <button
                key={t.value}
                type="button"
                aria-pressed={scope === t.value}
                onClick={() => {
                  setScope(t.value);
                  setShown(ARCHIVE_PAGE);
                }}
                className="px-chip px-4 py-2 text-[13px]"
                style={
                  scope === t.value
                    ? {
                        borderColor: "var(--accent)",
                        color: "var(--text)",
                        background: "var(--surface-alt)",
                        fontWeight: 600,
                      }
                    : { color: "var(--dim)" }
                }
              >
                {t.label}
              </button>
            ))}
          </div>
          <label className="sr-only" htmlFor="creator-search">
            Search creators by handle or wallet address
          </label>
          <input
            maxLength={60}
            id="creator-search"
            type="search"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Search handle or 0x address…"
            className="px-input ml-auto w-full text-sm sm:w-64"
          />
        </div>

        {creators.isPending && (
          <p className="py-10 text-center font-[family-name:var(--font-serif)] text-xl italic text-[var(--dim)]">
            Loading the archive<span className="px-blink">…</span>
          </p>
        )}
        {creators.error && (
          <div className="panel mt-6 p-6 sm:p-8">
            <p className="text-sm text-[var(--red)]">
              The archive couldn't load: {String(creators.error)}
            </p>
            <button
              type="button"
              className="btn-accent mt-4 px-5 py-2.5 text-sm"
              onClick={() => void creators.refetch()}
            >
              Try again
            </button>
          </div>
        )}
        {data && data.creators.length === 0 && (
          <div className="panel mt-6 p-6 sm:p-8">
            <p className="text-sm leading-relaxed text-[var(--dim)]">
              No creators match that search
              {scope === "feed" ? " inside My Circle" : ""}. Try a
              handle fragment or a wallet address.
            </p>
          </div>
        )}

        <div className="mt-2">
          {data?.creators.map((c, i) => (
            <div
              key={c.address}
              style={
                i > 0 ? { borderTop: "1px solid var(--border)" } : undefined
              }
            >
              <CreatorRow creator={c} onOpen={onOpen} />
            </div>
          ))}
        </div>

        {data && data.total > data.creators.length && (
          <div className="pt-2 text-center">
            <button
              type="button"
              className="btn-ghost px-5 py-2.5 text-sm"
              onClick={() => setShown((s) => s + ARCHIVE_PAGE)}
            >
              Show more · {fmtInt(data.creators.length)} of{" "}
              {fmtInt(data.total)}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

function CreatorRow({
  creator,
  onOpen,
}: {
  creator: Creator;
  onOpen: (address: string) => void;
}) {
  const inner = (
    <>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 flex-wrap items-baseline gap-2.5">
          <span className="min-w-0 truncate font-[family-name:var(--font-serif)] text-[19px] font-medium leading-tight">
            @{creator.handle}
          </span>
          {creator.creatorCoinSymbol && (
            <span className="font-mono text-xs text-[var(--accent2)]">
              ${creator.creatorCoinSymbol}
            </span>
          )}
          {creator.inFeed && <span className="status-live">● In the feed</span>}
          {creator.stillHoldsAnyCoin && (
            <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--dim)]">
              still held
            </span>
          )}
        </span>
        <span className="mt-1 block truncate text-[13px] text-[var(--dim)]">
          {fmtInt(creator.trades)} trades · {fmtUsd(creator.volumeUsd)}{" "}
          volume · last trade {fmtDate(creator.lastTrade)}
          {creator.contentCoinCount > 0 &&
            ` · ${fmtInt(creator.contentCoinCount)} content coins`}
        </span>
      </span>
      <span className="shrink-0 font-mono text-[11px] text-[var(--dim)]">
        {creator.creatorCoinAddress ? "coin →" : "zora.co ↗"}
      </span>
    </>
  );
  const cls =
    "flex w-full items-center gap-4 py-4 text-left transition-colors hover:bg-[var(--surface)] active:bg-[var(--surface-alt)]";
  if (creator.creatorCoinAddress) {
    return (
      <button
        type="button"
        className={cls}
        onClick={() => onOpen(creator.creatorCoinAddress as string)}
        aria-label={`${creator.handle} creator coin details`}
      >
        {inner}
      </button>
    );
  }
  return (
    <a
      className={cls}
      href={`https://zora.co/@${creator.handle}`}
      target="_blank"
      rel="noreferrer"
      aria-label={`${creator.handle} on Zora`}
    >
      {inner}
    </a>
  );
}

function CoinRow({
  coin,
  onOpen,
}: {
  coin: Coin;
  onOpen: (address: string) => void;
}) {
  const up = coin.marketCapDelta24h >= 0;
  return (
    <button
      type="button"
      onClick={() => onOpen(coin.address)}
      className="flex w-full items-center gap-4 py-5 text-left transition-colors hover:bg-[var(--surface)] active:bg-[var(--surface-alt)]"
      aria-label={`${coin.name} ($${coin.symbol}) details`}
    >
      <span
        className="shrink-0 overflow-hidden rounded-[10px]"
        style={{ border: "1px solid var(--border)" }}
      >
        <CoinArt imageUrl={coin.imageUrl} seed={coin.address} size={56} alt="" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2.5">
          <span className="min-w-0 truncate font-[family-name:var(--font-serif)] text-[21px] font-medium leading-tight">
            {coin.name}
          </span>
          <span className="min-w-0 truncate font-mono text-xs text-[var(--accent2)]">
            ${coin.symbol}
          </span>
        </span>
        <span className="mt-1 block truncate text-[13px] text-[var(--dim)]">
          {coin.creatorHandle
            ? `@${coin.creatorHandle}`
            : shortAddr(coin.creatorAddress)}
          {" · "}
          {fmtInt(coin.uniqueHolders)} holders · {timeAgo(coin.createdAt)}
        </span>
      </span>
      <span className="shrink-0 text-right">
        <span className="block text-[17px] font-medium tabular-nums">
          {fmtPrice(coin.priceUsd)}
        </span>
        <span className="mt-1 block font-mono text-[11px]">
          <span className="text-[var(--dim)]">
            MC {fmtUsd(coin.marketCap)}
          </span>{" "}
          <span style={{ color: up ? "var(--green)" : "var(--red)" }}>
            {fmtDelta(deltaPct(coin.marketCap, coin.marketCapDelta24h))}
          </span>
        </span>
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Live chart — an embedded chart with the pump.fun feel (candles +
// recent trades). GeckoTerminal is the default (it indexes small V4
// pools); Dexscreener is the alternate when it has a pair. The URLs
// are resolved server-side in getCoinDetail — the client only picks
// which one to show. When neither provider has the pool, the
// graceful state says so and links to Zora instead of rendering a
// broken frame.
// ---------------------------------------------------------------------------

function CoinChart({ detail }: { detail: CoinDetailData }) {
  const gt = detail.chartGeckoterminalUrl;
  const dex = detail.chartDexscreenerUrl;
  const [provider, setProvider] = useState<"geckoterminal" | "dexscreener">(
    gt ? "geckoterminal" : "dexscreener",
  );

  if (!gt && !dex) {
    return (
      <section aria-label="Chart">
        <div className="flex items-baseline gap-3">
          <span className="tag">Chart</span>
          <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
            Price chart
          </h2>
        </div>
        <div className="panel mt-4 p-6">
          <p className="text-sm leading-relaxed text-[var(--dim)]">
            No chart indexed for this coin yet — neither GeckoTerminal
            nor Dexscreener has picked up this pool. It usually appears
            once the pool has a little trading history.
          </p>
          <a
            href={detail.zoraUrl}
            target="_blank"
            rel="noreferrer"
            className="btn-ghost mt-4 inline-block px-4 py-2.5 text-[13px]"
          >
            View on Zora ↗
          </a>
        </div>
      </section>
    );
  }

  // The early return above proves at least one URL exists, so the
  // "" fallback is unreachable — it only satisfies the types.
  const src: string =
    provider === "dexscreener" && dex ? dex : (gt ?? dex ?? "");
  const providerName =
    provider === "dexscreener" && dex ? "Dexscreener" : "GeckoTerminal";

  return (
    <section aria-label="Chart">
      <div className="flex flex-wrap items-baseline gap-3">
        <span className="tag">Chart</span>
        <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
          Price chart
        </h2>
        {gt && dex && (
          <span
            className="ml-auto flex gap-2"
            role="group"
            aria-label="Chart provider"
          >
            {(
              [
                ["geckoterminal", "GeckoTerminal"],
                ["dexscreener", "Dexscreener"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={provider === value}
                onClick={() => setProvider(value)}
                className="px-chip px-3 py-1.5 text-xs"
                style={
                  provider === value
                    ? {
                        borderColor: "var(--accent)",
                        color: "var(--text)",
                        background: "var(--surface-alt)",
                        fontWeight: 600,
                      }
                    : { color: "var(--dim)" }
                }
              >
                {label}
              </button>
            ))}
          </span>
        )}
      </div>
      <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
        Candles and recent trades, live from {providerName} — the chart
        runs on their page, Pixelpad just frames it.
      </p>
      <div
        className="mt-4 overflow-hidden rounded-[var(--radius)]"
        style={{ border: "1px solid var(--border)" }}
      >
        <iframe
          src={src}
          title={`${detail.symbol} price chart`}
          loading="lazy"
          allow="clipboard-write"
          allowFullScreen
          style={{
            width: "100%",
            height: 480,
            display: "block",
            border: 0,
            background: "var(--surface)",
          }}
        />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Coin detail overlay
// ---------------------------------------------------------------------------

export function CoinDetail({
  address,
  onClose,
}: {
  address: string;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ["coin", address],
    queryFn: () => feedApi.getCoin(address),
  });
  const d = detail.data;

  return (
    <div
      className="fixed inset-0 z-40 overflow-y-auto bg-[var(--bg)]"
      role="dialog"
      aria-modal="true"
      aria-label="Coin details"
    >
      <div className="mx-auto max-w-3xl px-5 pb-24 pt-safe sm:px-6">
        <div className="sticky top-0 z-10 -mx-5 border-b border-[var(--border)] bg-[var(--bg)] px-5 py-4 sm:-mx-6 sm:px-6">
          <button
            type="button"
            onClick={onClose}
            className="btn-ghost px-4 py-2 text-xs"
          >
            ← Back to feed
          </button>
        </div>

        {detail.isPending && (
          <p className="mt-12 text-center font-[family-name:var(--font-serif)] text-xl italic text-[var(--dim)]">
            Loading<span className="px-blink">…</span>
          </p>
        )}
        {detail.error && (
          <div className="panel mt-8 p-6 sm:p-8">
            <p className="text-sm text-[var(--red)]">
              Couldn't load this coin: {String(detail.error)}
            </p>
            <button
              type="button"
              className="btn-accent mt-4 px-5 py-2.5 text-sm"
              onClick={() => void detail.refetch()}
            >
              Try again
            </button>
          </div>
        )}

        {d && (
          <div className="mt-10 space-y-12">
            <div className="flex items-start gap-5">
              <span
                className="shrink-0 overflow-hidden rounded-2xl"
                style={{ border: "1px solid var(--border)" }}
              >
                <CoinArt
                  imageUrl={d.imageUrl}
                  seed={d.address}
                  size={96}
                  alt={`${d.name} art`}
                />
              </span>
              <div className="min-w-0">
                <h2 className="font-[family-name:var(--font-serif)] text-[32px] font-medium leading-[1.05] sm:text-4xl">
                  {d.name}{" "}
                  <span className="whitespace-nowrap font-mono text-base text-[var(--accent2)]">
                    ${d.symbol}
                  </span>
                </h2>
                <p className="mt-3 font-mono text-[11px] leading-relaxed text-[var(--dim)]">
                  by{" "}
                  {d.creatorHandle
                    ? `@${d.creatorHandle}`
                    : shortAddr(d.creatorAddress)}
                  {d.poolCurrencySymbol &&
                    ` · pool paired with ${d.poolCurrencySymbol}`}
                  {d.createdAt && ` · launched ${timeAgo(d.createdAt)}`}
                </p>
                <p className="mt-1 break-all font-mono text-[11px] text-[var(--dim)]">
                  {d.address}
                </p>
              </div>
            </div>

            {d.description && (
              <p className="max-w-xl font-[family-name:var(--font-serif)] text-xl italic leading-relaxed text-[var(--text)]">
                {d.description}
              </p>
            )}

            <div className="grid grid-cols-2 gap-x-8 gap-y-7 sm:grid-cols-3">
              <Stat label="Price" value={fmtPrice(d.priceUsd)} large />
              <Stat label="Market cap" value={fmtUsd(d.marketCap)} />
              <Stat
                label="24h change"
                value={fmtDelta(deltaPct(d.marketCap, d.marketCapDelta24h))}
                tone={d.marketCapDelta24h >= 0 ? "up" : "down"}
              />
              <Stat label="Volume 24h" value={fmtUsd(d.volume24h)} />
              <Stat label="Volume all-time" value={fmtUsd(d.totalVolume)} />
              <Stat label="Holders" value={fmtInt(d.uniqueHolders)} />
              <Stat label="Liquidity" value={fmtUsd(d.liquidityUsd)} />
              <Stat
                label="Buys / sells 24h"
                value={
                  d.buys24h != null && d.sells24h != null
                    ? `${fmtInt(d.buys24h)} / ${fmtInt(d.sells24h)}`
                    : "—"
                }
              />
              <Stat
                label="Price 1h / 6h"
                value={`${fmtDelta(d.priceChange1h)} / ${fmtDelta(d.priceChange6h)}`}
              />
            </div>

            {d.liveError && (
              <p className="font-mono text-[11px] leading-relaxed text-[var(--dim)]">
                live Zora read hit a snag ({d.liveError}) — showing the
                last cached numbers.
              </p>
            )}

            <CoinChart detail={d} />

            <BuyPanel address={d.address} symbol={d.symbol} zoraUrl={d.zoraUrl} />

            <div className="flex flex-col gap-3 sm:flex-row">
              <a
                href={d.zoraUrl}
                target="_blank"
                rel="noreferrer"
                className="btn-ghost flex-1 px-4 py-3 text-center text-[13px]"
              >
                Trade on Zora ↗
              </a>
              {d.dexUrl && (
                <a
                  href={d.dexUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="btn-ghost flex-1 px-4 py-3 text-center text-[13px]"
                >
                  Chart on Dexscreener ↗
                </a>
              )}
              <a
                href={d.basescanUrl}
                target="_blank"
                rel="noreferrer"
                className="btn-ghost flex-1 px-4 py-3 text-center text-[13px]"
              >
                Basescan ↗
              </a>
            </div>
            <p className="text-xs leading-relaxed text-[var(--dim)]">
              Stats from Zora and Dexscreener, fetched just now. Buys
              through this page run from your own wallet — Pixelpad
              never takes custody of funds or keys. Coins are
              speculative; most go to zero.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
