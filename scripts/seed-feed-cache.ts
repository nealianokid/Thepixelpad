// Seed the Pixelpad durable feed cache from this VM, where Zora works.
// Runs the app's own refresh logic (lib/data.ts refreshOnce) so the
// cache shape, health guard, and Blob persist are exactly production's.
// The Blob token comes from .env.local (BLOB_READ_WRITE_TOKEN) — never
// from this file, never printed. Run: npx tsx scripts/seed-feed-cache.ts
// No GitHub push; no app behavior change; the guard is untouched.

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

  const { refreshOnce, getFeed, refreshActivityOnce } = await import(
    "../lib/data"
  );

  const started = Date.now();
  const result = await refreshOnce();
  console.log(
    JSON.stringify({
      ok: result.ok,
      coinCount: result.coinCount,
      refreshedAt: result.refreshedAt,
      error: result.error,
      elapsedMs: Date.now() - started,
    }),
  );
  if (!result.ok) {
    console.error("Refresh unhealthy — did NOT seed a crippled cache. Stopping.");
    process.exit(2);
  }

  const feedNew = await getFeed({ list: "NEW", force: false });
  const feedCircle = await getFeed({ list: "CIRCLE", force: false });
  console.log(
    JSON.stringify({
      NEW: feedNew.coins.length,
      CIRCLE: feedCircle.coins.length,
      asOf: feedNew.asOf,
      stale: feedNew.stale,
    }),
  );
  if (feedNew.coins.length === 0) {
    console.error("NEW list empty after a healthy refresh — unexpected. Stopping.");
    process.exit(3);
  }
  console.log("Seed complete: healthy cache persisted to Blob (feed-cache.json).");

  // Activity snapshot: same cron, same Blob store, right after the
  // feed — the activity refresh reads the just-seeded feed cache for
  // its pool set and coin metadata. An unhealthy activity refresh
  // warns but never fails the seed: the feed is the primary payload
  // and the last good activity snapshot stays live.
  const activityStarted = Date.now();
  const activity = await refreshActivityOnce();
  console.log(
    JSON.stringify({
      activityOk: activity.ok,
      activityEvents: activity.eventCount,
      activityCoins: activity.coinCount,
      activityCoinsWithSwaps: activity.coinsWithSwaps,
      activityRefreshedAt: activity.refreshedAt,
      activityError: activity.error,
      activityElapsedMs: Date.now() - activityStarted,
    }),
  );
  if (!activity.ok) {
    console.error(
      "Activity refresh unhealthy — kept the last good snapshot (activity-cache.json).",
    );
  } else {
    console.log("Activity seed complete: snapshot persisted to Blob (activity-cache.json).");
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
