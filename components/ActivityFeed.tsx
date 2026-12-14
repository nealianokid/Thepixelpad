// Activity feed — recent trades across the circle's coins, newest
// first. Read-only: it ranks nothing and sells nothing, it just
// shows what actually traded, with the receipt for every row
// (Basescan tx link). Data is a cached snapshot from Zora's own
// /coinSwaps endpoint, refreshed by the 30-minute seed — the page
// says so plainly and shows the refresh time, never a live-ticker
// pretense. The client re-reads the snapshot every 60 seconds so a
// fresh seed lands without a reload.

"use client";

import { useCallback, useEffect, useState } from "react";
import { CoinArt, fmtInt, fmtUsd, shortAddr, timeAgo } from "./ui";

export interface ActivityEvent {
  id: string;
  coinAddress: string;
  coinSymbol: string;
  coinName: string;
  imageUrl: string | null;
  traderAddress: string;
  traderHandle: string | null;
  side: "BUY" | "SELL";
  coinAmount: number;
  usdAmount: number | null;
  poolCurrencySymbol: string | null;
  txHash: string;
  timestamp: string;
}

interface ActivityResponse {
  events: ActivityEvent[];
  minUsd?: number;
  asOf: string | null;
  oldestEventAt: string | null;
  coinsChecked: number;
  coinsWithSwaps: number;
  warnings: string[];
  partial: boolean;
  stale: boolean;
}

type Filter = "all" | "BUY" | "SELL";

function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

export function ActivityFeed({ onOpen }: { onOpen: (address: string) => void }) {
  const [data, setData] = useState<ActivityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");

  const load = useCallback(async (silent: boolean) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/activity");
      if (!res.ok) throw new Error(`Activity lookup answered HTTP ${res.status}`);
      setData((await res.json()) as ActivityResponse);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Activity lookup failed.");
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  // Initial load, then re-read the cached snapshot every 60 seconds
  // so a fresh seed lands without a reload. Silent re-reads never
  // flash the loading state.
  useEffect(() => {
    void load(false);
    const t = setInterval(() => void load(true), 60_000);
    return () => clearInterval(t);
  }, [load]);

  // Background refresh when the snapshot is stale: once per as-of
  // stamp, so a failed refresh doesn't loop. The seed owns the
  // refresh; this is only the fallback when the seed is behind.
  const [bgStamp, setBgStamp] = useState<string | null>(null);
  useEffect(() => {
    if (!data?.stale) return;
    const stamp = data.asOf ?? "never";
    if (bgStamp === stamp) return;
    setBgStamp(stamp);
    void (async () => {
      try {
        await fetch("/api/activity", { method: "POST" });
        await load(true);
      } catch {
        // The stale snapshot stays on screen; the warning says so.
      }
    })();
  }, [data?.stale, data?.asOf, bgStamp, load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await fetch("/api/activity", { method: "POST" });
      await load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Refresh failed.");
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  // Dust floor ($0.30+): the API filters server-side; repeat it
  // here so counts and rows can never disagree with the note.
  const minUsd = data?.minUsd ?? 0.3;
  const shown = (data?.events ?? []).filter(
    (e) => e.usdAmount !== null && e.usdAmount >= minUsd,
  );
  const events = shown.filter((e) => filter === "all" || e.side === filter);
  const buys = shown.filter((e) => e.side === "BUY").length;
  const sells = shown.filter((e) => e.side === "SELL").length;

  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="font-[family-name:var(--font-serif)] text-[34px] font-medium leading-tight">
            Recent trades
          </h1>
          <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
            What actually traded across the circle&apos;s coins — newest
            first, with the receipt for every row. A snapshot refreshed
            every ten minutes, not a live wire.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={refreshing}
          className="btn-ghost mt-2 shrink-0 px-4 py-2 text-xs disabled:opacity-60"
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {loading && !data && (
        <p className="mt-10 text-sm text-[var(--dim)]">
          Reading the circle&apos;s recent trades…
        </p>
      )}

      {error && (
        <div className="mt-8 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
          <p className="text-sm text-[var(--text)]">{error}</p>
          <button
            type="button"
            onClick={() => void load(false)}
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
                  These rows are the last good snapshot — hit Refresh to try again.
                </p>
              )}
            </div>
          )}

          <p className="mt-6 text-xs leading-relaxed text-[var(--dim)]">
            {fmtInt(shown.length)} trades (${minUsd.toFixed(2)}+ only) ·{" "}
            {fmtInt(data.coinsWithSwaps)} of{" "}
            {fmtInt(data.coinsChecked)} coins checked had recent swaps ·
            snapshot as of{" "}
            {data.asOf ? timeAgo(data.asOf) : "—"}
            {data.stale ? " (stale — refreshing in the background)" : ""} ·
            oldest trade shown{" "}
            {data.oldestEventAt ? timeAgo(data.oldestEventAt) : "—"}
          </p>

          <div className="mt-6 flex flex-wrap gap-2" role="group" aria-label="Trade side filter">
            {(
              [
                ["all", `All (${fmtInt(shown.length)})`],
                ["BUY", `Buys (${fmtInt(buys)})`],
                ["SELL", `Sells (${fmtInt(sells)})`],
              ] as Array<[Filter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                className="px-chip px-4 py-2 text-[13px]"
                style={
                  filter === key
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
          </div>

          {events.length === 0 && !loading && (
            <div className="panel mt-6 p-6 sm:p-8">
              <p className="text-sm leading-relaxed text-[var(--dim)]">
                {filter === "all"
                  ? "No recent trades in this snapshot. Hit Refresh to pull the latest from Zora."
                  : `No ${filter === "BUY" ? "buys" : "sells"} in this snapshot — try All.`}
              </p>
            </div>
          )}

          <div className="mt-4">
            {events.map((e, i) => (
              <div
                key={e.id}
                style={
                  i > 0 ? { borderTop: "1px solid var(--border)" } : undefined
                }
              >
                <ActivityRow event={e} onOpen={onOpen} />
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function ActivityRow({
  event,
  onOpen,
}: {
  event: ActivityEvent;
  onOpen: (address: string) => void;
}) {
  const isBuy = event.side === "BUY";
  return (
    <div className="flex items-center gap-4 py-4">
      <button
        type="button"
        onClick={() => onOpen(event.coinAddress)}
        className="flex min-w-0 flex-1 items-center gap-3.5 text-left"
        aria-label={`${event.coinName} ($${event.coinSymbol}) details`}
      >
        <span
          className="shrink-0 overflow-hidden rounded-[10px]"
          style={{ border: "1px solid var(--border)" }}
        >
          <CoinArt imageUrl={event.imageUrl} seed={event.coinAddress} size={44} alt="" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-baseline gap-2">
            <span className="truncate font-[family-name:var(--font-serif)] text-[18px] font-medium leading-tight">
              {event.coinName}
            </span>
            <span className="font-mono text-xs text-[var(--accent2)]">
              ${event.coinSymbol}
            </span>
            <span
              className="font-mono text-[11px] font-medium uppercase tracking-[0.08em]"
              style={{ color: isBuy ? "var(--green)" : "var(--red)" }}
            >
              {isBuy ? "Buy" : "Sell"}
            </span>
          </span>
          <span className="mt-1 block truncate text-[13px] text-[var(--dim)]">
            {event.traderHandle
              ? `@${event.traderHandle}`
              : shortAddr(event.traderAddress)}
            {" · "}
            {fmtTokens(event.coinAmount)} {event.coinSymbol}
            {event.poolCurrencySymbol ? ` · paid in ${event.poolCurrencySymbol}` : ""}
            {" · "}
            {timeAgo(event.timestamp)}
          </span>
        </span>
        <span className="shrink-0 text-right">
          <span className="block text-[17px] font-medium tabular-nums">
            {fmtUsd(event.usdAmount)}
          </span>
          <a
            href={`https://basescan.org/tx/${event.txHash}`}
            target="_blank"
            rel="noreferrer"
            onClick={(ev) => ev.stopPropagation()}
            className="mt-1 block font-mono text-[11px] text-[var(--dim)] underline-offset-2 hover:underline"
          >
            Basescan ↗
          </a>
        </span>
      </button>
    </div>
  );
}
