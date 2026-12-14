// Shared display helpers for Pixelpad: number formatting, coin art with a
// deterministic pixel identicon fallback, and small stat blocks.

import { useState } from "react";

export function fmtUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n === 0) return "$0";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(6)}`;
}

// Market cap display with a sanity ceiling: Zora returns absurd
// caps (10^21) for some legacy content coins — those read as "—",
// never as a bold focal number.
export function fmtMcap(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0 || n >= 10_000_000_000)
    return "—";
  return fmtUsd(n);
}

export function fmtPrice(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n === 0 || n >= 100_000) return "—";
  if (n >= 1) return `$${n.toFixed(4)}`;
  if (n >= 0.0001) return `$${n.toFixed(6)}`;
  // Sub-micro prices: show as $0.0₍₅₎123 style using subscript zero count.
  const s = n.toFixed(20);
  const frac = s.split(".")[1] ?? "";
  let zeros = 0;
  while (frac[zeros] === "0") zeros++;
  const sig = frac.slice(zeros, zeros + 4);
  const subs = "₀₁₂₃₄₅₆₇₈₉";
  const zeroCount = zeros
    .toString()
    .split("")
    .map((d) => subs[Number(d)] ?? "")
    .join("");
  return `$0.0${zeroCount}${sig}`;
}

export function fmtDelta(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(1)}%`;
}

// Zora's marketCapDelta24h is a USD change, not a percent. Derive the
// percent move from the current cap and the 24h-ago cap (cap − delta).
export function deltaPct(
  marketCap: number,
  deltaUsd: number,
): number | null {
  const before = marketCap - deltaUsd;
  if (!Number.isFinite(before) || before <= 0) return null;
  return (deltaUsd / before) * 100;
}

export function fmtInt(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function shortAddr(a: string | null | undefined): string {
  if (!a) return "";
  if (a.length <= 13) return a;
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

// Deterministic 5x5 mirrored pixel identicon from an address — the honest
// placeholder when a coin has no art (or its art failed to load).
export function PixelIdenticon({
  seed,
  size = 56,
}: {
  seed: string;
  size?: number;
}) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hue = Math.abs(h) % 360;
  const cells: Array<{ x: number; y: number }> = [];
  let bits = Math.abs(h);
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      bits = (Math.imul(bits, 1103515245) + 12345) | 0;
      if ((bits >>> 16) & 1) {
        cells.push({ x, y });
        if (x !== 2) cells.push({ x: 4 - x, y });
      }
    }
  }
  const cell = size / 5;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
      style={{ imageRendering: "pixelated", display: "block" }}
    >
      <rect width={size} height={size} fill="#0b0a10" />
      {cells.map((c, i) => (
        <rect
          key={i}
          x={c.x * cell}
          y={c.y * cell}
          width={cell}
          height={cell}
          fill={`hsl(${hue} 90% 62%)`}
        />
      ))}
    </svg>
  );
}

export function CoinArt({
  imageUrl,
  seed,
  size = 56,
  alt,
}: {
  imageUrl: string | null;
  seed: string;
  size?: number;
  alt: string;
}) {
  // A stored art URL can still fail at load time (blob pruned, store
  // reset) — fall back to the identicon instead of a broken image.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (imageUrl && failedSrc !== imageUrl) {
    return (
      <img
        src={imageUrl}
        alt={alt}
        width={size}
        height={size}
        loading="lazy"
        onError={() => setFailedSrc(imageUrl)}
        style={{
          width: size,
          height: size,
          objectFit: "cover",
          imageRendering: "pixelated",
          display: "block",
          background: "#0b0a10",
        }}
      />
    );
  }
  return <PixelIdenticon seed={seed} size={size} />;
}

export function Stat({
  label,
  value,
  tone,
  large,
}: {
  label: string;
  value: string;
  tone?: "up" | "down" | undefined;
  // Hero stat: the one number a screen leads with (market cap on
  // the detail page) gets the bigger serif size.
  large?: boolean;
}) {
  const color =
    tone === "up"
      ? "var(--green)"
      : tone === "down"
        ? "var(--red)"
        : "var(--text)";
  return (
    <div>
      <div className="text-[10px] font-medium uppercase tracking-[0.18em] text-[var(--dim)]">
        {label}
      </div>
      <div
        className={`mt-1.5 font-[family-name:var(--font-serif)] font-medium leading-none tabular-nums ${
          large ? "text-[32px]" : "text-[26px]"
        }`}
        style={{ color }}
      >
        {value}
      </div>
    </div>
  );
}
