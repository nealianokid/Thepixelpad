"use client";

// The shareable coin page: the same detail view the feed opens as an
// overlay, at its own URL — /coin/<contract address>. "Back to feed"
// returns to the feed at /.

import { useRouter } from "next/navigation";
import { CoinDetail } from "@/components/Shell";

export function CoinPageClient({ address }: { address: string }) {
  const router = useRouter();
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <CoinDetail address={address} onClose={() => router.push("/")} />
    </div>
  );
}
