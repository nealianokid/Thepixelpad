// /earnings — the creator earnings dashboard. A standalone route
// so the view is deep-linkable; the Shell tab renders the same
// <EarningsDashboard /> component once wired (see EARNINGS_SPEC.md).
// The header here is deliberately minimal — the Shell owns the full
// header on the home page, and this route must not duplicate it.
// Logo served from Zora's CDN, same as Shell.

import Link from "next/link";
import { EarningsDashboard } from "@/components/EarningsDashboard";

const pixelpadProfile =
  "https://scontent-iad4-1.choicecdn.com/-/rs:fit:600:600/f:best/aHR0cHM6Ly9tYWdpYy5kZWNlbnRyYWxpemVkLWNvbnRlbnQuY29tL2lwZnMvYmFmeWJlaWFub3h0MjJiMmh1NGx1bWE3c25sYW1rdmpuc282ZWltZmtlamUyeHZ4ZzVlcG80MjdoZWk=";

export const metadata = {
  title: "Creator earnings — Pixelpad",
  description:
    "What launching through Pixelpad earns the circle's creators: estimated 0.50% creator earnings per coin, ranked, with vesting claimable read on-chain.",
};

export default function EarningsPage() {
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
          <Link
            href="/"
            className="btn-ghost shrink-0 px-4 py-2 text-xs"
          >
            ← Back to feed
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-5 pb-24 pt-10 sm:px-6">
        <EarningsDashboard />
      </main>
    </div>
  );
}
