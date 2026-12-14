// Vested — vested balance claimable for the circle's creators.
// Each row: creator name, pic, current market cap, claimable
// amount. Nothing else. Claimable is read on-chain per creator
// coin (getClaimableAmount from the creator's wallet); a failed
// read shows "not available", never zero.

"use client";

import { useCallback, useEffect, useState } from "react";
import { CoinArt, fmtUsd } from "./ui";
import { useWallet } from "./Wallet";

interface VestedCreator {
  handle: string;
  creatorAddress: string;
  creatorCoinAddress: string;
  imageUrl: string | null;
  marketCapUsd: number | null;
  claimableTokens: number | null;
  claimableUsd: number | null;
}

interface VestedResponse {
  asOf: string;
  creators: VestedCreator[];
  partial: boolean;
  warnings: string[];
}

function fmtTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

export function VestedView() {
  const wallet = useWallet();
  const [data, setData] = useState<VestedResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/vested");
      if (!res.ok) throw new Error(`Vested lookup answered HTTP ${res.status}`);
      setData((await res.json()) as VestedResponse);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Vested lookup failed.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mine = wallet.account
    ? (data?.creators.find(
        (c) =>
          c.creatorAddress.toLowerCase() ===
          (wallet.account as string).toLowerCase(),
      ) ?? null)
    : null;

  return (
    <div>
      <div>
        <h1 className="font-[family-name:var(--font-serif)] text-[34px] font-medium leading-tight">
          Vested
        </h1>
        <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          Creator coins vest over time — half the supply unlocks
          gradually to the creator instead of landing all at once.
          The claimable amount is the vested balance available to be
          claimed right now, read live on-chain. It keeps growing
          until it&apos;s claimed.
        </p>
        {mine && (
          <p className="mt-3 text-[15px] leading-relaxed text-[var(--text)]">
            Your wallet:{" "}
            <strong>
              {mine.claimableTokens === null
                ? "claimable not available"
                : `${fmtTokens(mine.claimableTokens)} claimable`}
              {mine.claimableUsd !== null
                ? ` (${fmtUsd(mine.claimableUsd)})`
                : ""}
            </strong>
          </p>
        )}
      </div>

      {loading && !data && (
        <p className="mt-10 text-sm text-[var(--dim)]">
          Reading vesting on-chain…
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

          <ol className="mt-8 overflow-hidden rounded-[var(--radius)] border border-[var(--border)]">
            {data.creators.map((c) => (
              <li
                key={c.creatorAddress}
                className="flex items-center gap-3 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-3.5 last:border-b-0"
              >
                <CoinArt
                  imageUrl={c.imageUrl}
                  seed={c.creatorCoinAddress}
                  size={40}
                  alt=""
                />
                <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-[var(--text)]">
                  {c.handle}
                </span>
                <span className="shrink-0 text-right">
                  <span className="block text-[13px] font-medium text-[var(--text)] tabular-nums">
                    {c.marketCapUsd === null ? "—" : fmtUsd(c.marketCapUsd)}
                  </span>
                  <span className="mt-0.5 block text-xs text-[var(--dim)]">
                    market cap
                  </span>
                </span>
                <span className="w-28 shrink-0 text-right">
                  <span className="block text-[13px] font-medium text-[var(--text)] tabular-nums">
                    {c.claimableTokens === null
                      ? "not available"
                      : `${fmtTokens(c.claimableTokens)} claimable`}
                  </span>
                  <span className="mt-0.5 block text-xs text-[var(--dim)] tabular-nums">
                    {c.claimableUsd === null ? "—" : fmtUsd(c.claimableUsd)}
                  </span>
                </span>
              </li>
            ))}
          </ol>
          {data.creators.length === 0 && !loading && (
            <p className="mt-6 text-sm text-[var(--dim)]">
              No creators came back — try Refresh.
            </p>
          )}

          <button
            type="button"
            onClick={() => void load()}
            className="btn-ghost mt-6 px-4 py-2 text-xs"
          >
            Refresh
          </button>
        </>
      )}
    </div>
  );
}
