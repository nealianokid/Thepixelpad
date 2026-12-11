// Earnings dashboard — what launching through Pixelpad earns the
// circle's creators. Read-only: it ranks the 99 circle creators by
// estimated creator earnings and shows the math behind every number,
// so a creator can see exactly where the figure comes from.
//
//   estimated creator earnings = 0.50% x lifetime trading volume
//   of the creator's coins (their creator coin + their content
//   coins in the feed universe)
//
// Lifetime volume is Zora's reported totalVolume per coin — the only
// keyless lifetime source (GeckoTerminal's OHLCV endpoint answers
// 401 without an API key). Zora's totalVolume is known to freeze on
// quiet coins, so the page says so and the numbers are a floor, not
// a ceiling. Claimable is the creator coin's unclaimed vesting,
// read on-chain per creator — "not available" when the read fails,
// never invented as zero. Rewards are paid in ZORA by Zora; the
// dashboard shows USD estimates.

"use client";

import { useCallback, useEffect, useState } from "react";
import { CoinArt, Stat, fmtInt, fmtUsd, shortAddr, timeAgo } from "./ui";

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

type SortKey = "earnings" | "volume" | "claimable" | "name";

function fmtTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

export function EarningsDashboard() {
  const [data, setData] = useState<EarningsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sort, setSort] = useState<SortKey>("earnings");
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/earnings");
      if (!res.ok) throw new Error(`Earnings lookup answered HTTP ${res.status}`);
      setData((await res.json()) as EarningsResponse);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Earnings lookup failed.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const creators = data ? [...data.creators] : [];
  switch (sort) {
    case "earnings":
      creators.sort((a, b) => b.creatorEarningsUsd - a.creatorEarningsUsd);
      break;
    case "volume":
      creators.sort((a, b) => b.lifetimeVolumeUsd - a.lifetimeVolumeUsd);
      break;
    case "claimable":
      creators.sort((a, b) => (b.claimableUsd ?? -1) - (a.claimableUsd ?? -1));
      break;
    case "name":
      creators.sort((a, b) => a.handle.localeCompare(b.handle));
      break;
  }

  return (
    <div>
      <div>
        <h1 className="font-[family-name:var(--font-serif)] text-[34px] font-medium leading-tight">
          Creator earnings
        </h1>
        <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          What launching through Pixelpad earns the creators in the
          circle — ranked by estimated earnings. Every number shows
          its working below; nothing here is a payout promise.
        </p>
      </div>

      {loading && !data && (
        <p className="mt-10 text-sm text-[var(--dim)]">
          Reading the circle&apos;s coins and vesting…
        </p>
      )}

      {error && (
        <div className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
          <p className="text-sm text-[var(--text)]">{error}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="btn-ghost mt-4 px-4 py-2 text-xs"
          >
            Retry
          </button>
        </div>
      )}

      {data && (
        <>
          {(data.partial || data.warnings.length > 0) && (
            <div className="mt-8 rounded-[var(--radius)] border border-[#5a4a1f] bg-[#241d0d] p-4">
              {data.warnings.map((w, i) => (
                <p key={i} className="text-[13px] leading-relaxed text-[#e8c97a]">
                  {w}
                </p>
              ))}
              {data.partial && (
                <p className="mt-1 text-[13px] leading-relaxed text-[#e8c97a]">
                  These rows are partial — hit Refresh to try again.
                </p>
              )}
            </div>
          )}

          <div className="mt-8 grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-4">
            <Stat label="Est. creator earnings" value={fmtUsd(data.totals.creatorEarningsUsd)} large />
            <Stat label="Lifetime volume" value={fmtUsd(data.totals.lifetimeVolumeUsd)} />
            <Stat
              label="Claimable now"
              value={fmtUsd(data.totals.claimableUsd)}
            />
            <Stat label="Creators ranked" value={fmtInt(data.totals.creators)} />
          </div>
          <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
            {fmtInt(data.totals.coins)} coins counted · claimable read
            on-chain for {data.totals.claimableKnown} of{" "}
            {data.totals.creators} creator coins · feed as of{" "}
            {data.feedAsOf ? timeAgo(data.feedAsOf) : "—"}
            {data.feedStale ? " (stale — refreshing in the background)" : ""} ·
            earnings as of {timeAgo(data.asOf)}
          </p>

          <div className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
            <div className="text-[10px] font-medium uppercase tracking-[0.18em] text-[var(--dim)]">
              How the numbers work
            </div>
            <p className="mt-2.5 text-[13px] leading-relaxed text-[var(--text)]">
              A Zora creator earns{" "}
              <strong>0.50% of every trade</strong> on their coins —
              their creator coin plus every content coin they launched.
              Estimated earnings here are 0.50% × the lifetime trading
              volume of those coins. Lifetime volume is Zora&apos;s
              reported <em>totalVolume</em> per coin, which is known to
              freeze on quiet coins, so treat these as a floor, not a
              ceiling. Claimable is the creator coin&apos;s unclaimed
              vesting, read on-chain from the creator&apos;s own
              wallet. Rewards are paid in ZORA by Zora.
            </p>
            <button
              type="button"
              onClick={() => void load()}
              className="btn-ghost mt-4 px-4 py-2 text-xs"
            >
              Refresh
            </button>
          </div>

          <div className="mt-8 flex flex-wrap gap-2">
            {(
              [
                ["earnings", "Earnings"],
                ["volume", "Volume"],
                ["claimable", "Claimable"],
                ["name", "Name"],
              ] as Array<[SortKey, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSort(key)}
                className={`rounded-full border px-3.5 py-1.5 text-xs font-medium ${
                  sort === key
                    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                    : "border-[var(--border)] text-[var(--dim)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <ol className="mt-4 overflow-hidden rounded-[var(--radius)] border border-[var(--border)]">
            {creators.map((c, i) => {
              const top = c.coins[0] ?? null;
              const creatorCoin = c.coins.find((x) => x.isCreatorCoin) ?? null;
              const artUrl = creatorCoin?.imageUrl ?? top?.imageUrl ?? null;
              const isOpen = expanded === c.creatorAddress;
              return (
                <li
                  key={c.creatorAddress}
                  className="border-b border-[var(--border)] bg-[var(--surface)] last:border-b-0"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setExpanded(isOpen ? null : c.creatorAddress)
                    }
                    className="flex w-full items-center gap-3 px-4 py-3.5 text-left"
                  >
                    <span className="w-6 shrink-0 text-right font-[family-name:var(--font-serif)] text-[15px] text-[var(--dim)] tabular-nums">
                      {i + 1}
                    </span>
                    <CoinArt
                      imageUrl={artUrl}
                      seed={c.creatorCoinAddress ?? c.creatorAddress}
                      size={40}
                      alt=""
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[15px] font-medium text-[var(--text)]">
                        {c.handle}
                        {c.creatorCoinSymbol ? (
                          <span className="ml-2 text-[12px] font-normal text-[var(--dim)]">
                            ${c.creatorCoinSymbol}
                          </span>
                        ) : null}
                      </span>
                      <span className="mt-0.5 block truncate text-xs text-[var(--dim)]">
                        {c.coinCount} coin{c.coinCount === 1 ? "" : "s"}
                        {top ? ` · top: ${top.symbol} ${fmtUsd(top.volumeUsd)} vol` : " · no coins in the feed"}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="block font-[family-name:var(--font-serif)] text-[17px] font-medium text-[var(--text)] tabular-nums">
                        {fmtUsd(c.creatorEarningsUsd)}
                      </span>
                      <span className="mt-0.5 block text-xs text-[var(--dim)] tabular-nums">
                        {fmtUsd(c.lifetimeVolumeUsd)} vol
                      </span>
                    </span>
                    <span className="w-24 shrink-0 text-right">
                      <span className="block text-[13px] font-medium text-[var(--text)] tabular-nums">
                        {c.claimableTokens === null
                          ? "n/a"
                          : `${fmtTokens(c.claimableTokens)} claimable`}
                      </span>
                      <span className="mt-0.5 block text-xs text-[var(--dim)] tabular-nums">
                        {c.claimableUsd === null ? "not available" : fmtUsd(c.claimableUsd)}
                      </span>
                    </span>
                  </button>
                  {isOpen && (
                    <div className="border-t border-[var(--border)] bg-[var(--surface-alt)] px-4 py-3">
                      <div className="text-[10px] font-medium uppercase tracking-[0.18em] text-[var(--dim)]">
                        Coins counted — 0.50% of each coin&apos;s lifetime volume
                      </div>
                      {c.coins.length === 0 && (
                        <p className="mt-2 text-[13px] text-[var(--dim)]">
                          No coins for this creator in the feed universe
                          right now — nothing to count yet.
                        </p>
                      )}
                      <ul className="mt-2 space-y-1.5">
                        {c.coins.map((coin) => (
                          <li
                            key={coin.address}
                            className="flex items-center justify-between gap-3 text-[13px]"
                          >
                            <span className="min-w-0 truncate text-[var(--text)]">
                              {coin.name}{" "}
                              <span className="text-[var(--dim)]">
                                ${coin.symbol}
                                {coin.isCreatorCoin ? " · creator coin" : ""}
                              </span>
                            </span>
                            <span className="shrink-0 tabular-nums text-[var(--dim)]">
                              {fmtUsd(coin.volumeUsd)} vol →{" "}
                              <span className="text-[var(--text)]">
                                {fmtUsd(coin.earningsUsd)}
                              </span>
                            </span>
                          </li>
                        ))}
                      </ul>
                      <p className="mt-3 text-xs text-[var(--dim)]">
                        Creator wallet {shortAddr(c.creatorAddress)} ·
                        claimable read on-chain from that wallet
                        {c.claimableTokens === null
                          ? " — the read failed, so it is shown as not available rather than zero."
                          : ` — ${fmtTokens(c.claimableTokens)} ${c.creatorCoinSymbol ?? "tokens"} unclaimed.`}
                      </p>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          {creators.length === 0 && !loading && (
            <p className="mt-6 text-sm text-[var(--dim)]">
              No creators came back — try Refresh.
            </p>
          )}
        </>
      )}
    </div>
  );
}
