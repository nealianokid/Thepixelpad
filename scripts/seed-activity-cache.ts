// Refresh the Pixelpad activity snapshot from this VM, where Zora
// works. Runs the app's own refreshActivityOnce() (lib/data.ts) so
// the pool set, health guard, and Blob persist are exactly
// production's. The pool set reads the durable feed cache from Blob
// (seeded every 30 min by seed-feed-cache.ts); this script never
// runs the full feed refresh. The Blob token comes from .env.local
// (BLOB_READ_WRITE_TOKEN) — never from this file, never printed.
// Run: npx tsx scripts/seed-activity-cache.ts
// Cron: pixelpad-activity-seed, every 10 minutes (Neal, 2026-12-12).
// On Zora 429/502/504 the refresh stops cold and keeps the last
// good snapshot — exit 2, no retry into the rate limit.

import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

async function main(): Promise<void> {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const envPath = join(root, ".env.local");
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
  }
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    console.error("BLOB_READ_WRITE_TOKEN missing from .env.local — aborting.");
    process.exit(1);
  }

  const { refreshActivityOnce } = await import("../lib/data");

  const started = Date.now();
  const activity = await refreshActivityOnce();
  console.log(
    JSON.stringify({
      ok: activity.ok,
      activityEvents: activity.eventCount,
      activityCoins: activity.coinCount,
      activityCoinsWithSwaps: activity.coinsWithSwaps,
      activityRefreshedAt: activity.refreshedAt,
      activityError: activity.error,
      activityElapsedMs: Date.now() - started,
    }),
  );
  if (!activity.ok) {
    console.error(
      "Activity refresh unhealthy — kept the last good snapshot (activity-cache.json).",
    );
    process.exit(2);
  }
  console.log(
    "Activity seed complete: snapshot persisted to Blob (activity-cache.json).",
  );
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
