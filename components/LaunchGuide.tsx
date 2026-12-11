"use client";

// Launch tab: the INSERT COIN form that prepares a deploy pack for the
// Zora direct-deploy pipeline, plus the user's launch records with pack
// copy/download, status flow, and verified mark-as-launched.

import { useState, type ChangeEvent, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CoinArt, fmtUsd, shortAddr, timeAgo } from "./ui";
import { useWallet } from "./Wallet";
import {
  WALLET_APP_LINKS,
  matchWalletApp,
  openInWalletApp,
} from "./Wallet";
import {
  FIRST_BUY_USD,
  LAUNCH_FEE_USD,
  useUserSignedDeploy,
  type DeployPhase,
} from "../lib/deploy-user-signed";

// Launch records live behind this project's own API routes
// (app/api/launches, app/api/setup) — the standalone twin of the
// hosted app's launch actions, same shapes.
interface Launch {
  id: number;
  name: string;
  ticker: string;
  description: string;
  imageUrl: string | null;
  backingCurrency: "ZORA" | "WETH" | "CC_8BITKID";
  targetMcapUsd: number | null;
  firstBuyUsd: number | null;
  creatorWallet: string;
  referrerWallet: string;
  status: "draft" | "ready" | "launched";
  contractAddress: string | null;
  txHash: string | null;
  createdAt: string;
  updatedAt: string;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  const data = (await res.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!res.ok || !data) {
    throw new Error(
      data?.error ?? `Request failed (HTTP ${res.status}).`,
    );
  }
  return data;
}

const launchApi = {
  list: () => apiJson<{ launches: Launch[] }>("/api/launches"),
  create: (body: unknown) =>
    apiJson<{ launch: Launch; packJson: string }>("/api/launches", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  pack: (id: number) =>
    apiJson<{ packJson: string }>(`/api/launches?pack=${id}`),
  update: (body: unknown) =>
    apiJson<{ ok: boolean; message: string | null; launch: Launch }>(
      "/api/launches",
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  remove: (id: number) =>
    apiJson<{ ok: true }>(`/api/launches?id=${id}`, { method: "DELETE" }),
  getSetup: () => apiJson<{ namePick: string | null }>("/api/setup"),
  setNamePick: (name: string) =>
    apiJson<{ ok: true }>("/api/setup", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
};

function fileToBase64(
  file: File,
): Promise<{ dataBase64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? "");
      resolve({
        dataBase64: s.slice(s.indexOf(",") + 1),
        mimeType: file.type,
      });
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error("Couldn't read that file."));
    reader.readAsDataURL(file);
  });
}

type Backing = "ZORA" | "WETH" | "CC_8BITKID";

const BACKING_OPTIONS: Array<{
  value: Backing;
  label: string;
  blurb: string;
}> = [
  {
    value: "ZORA",
    label: "ZORA",
    blurb: "Standard Zora pairing — deepest, simplest. The default.",
  },
  {
    value: "WETH",
    label: "WETH (ETH)",
    blurb: "ETH-backed pool, the way FUNNY MONEY (BAGS) launched.",
  },
  {
    value: "CC_8BITKID",
    label: "$8bitkid CC",
    blurb: "Pair against the 8bitkid creator coin, the way the 8BITKID content coin launched.",
  },
];

const AGENT_SMART_WALLET = "0xcc8f42fc616a08467216d26b74f66ace700f6684";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }
}

function downloadJson(filename: string, text: string) {
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function LaunchView() {
  const queryClient = useQueryClient();
  const launches = useQuery({
    queryKey: ["launches"],
    queryFn: () => launchApi.list(),
  });

  const [name, setName] = useState("");
  const [ticker, setTicker] = useState("");
  const [description, setDescription] = useState("");
  const [backing, setBacking] = useState<Backing>("ZORA");
  const [targetMcap, setTargetMcap] = useState("");
  const [firstBuy, setFirstBuy] = useState("");
  const [creatorWallet, setCreatorWallet] = useState("");
  const [referrerWallet, setReferrerWallet] = useState(AGENT_SMART_WALLET);
  const wallet = useWallet();
  const [image, setImage] = useState<{
    dataBase64: string;
    mimeType: string;
    previewUrl: string;
  } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [justCreated, setJustCreated] = useState<{
    launch: Launch;
    packJson: string;
  } | null>(null);

  const create = useMutation({
    mutationFn: async () =>
      launchApi.create({
        name: name.trim(),
        ticker: ticker.trim(),
        description: description.trim(),
        backingCurrency: backing,
        targetMcapUsd: targetMcap.trim() ? Number(targetMcap) : null,
        firstBuyUsd: firstBuy.trim() ? Number(firstBuy) : null,
        creatorWallet: creatorWallet.trim(),
        referrerWallet: referrerWallet.trim(),
        image: image
          ? { dataBase64: image.dataBase64, mimeType: image.mimeType }
          : null,
      }),
    onSuccess: (res) => {
      setJustCreated(res);
      setFormError(null);
      void queryClient.invalidateQueries({ queryKey: ["launches"] });
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : String(e)),
  });

  const onImage = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 3_000_000) {
      setFormError("Coin art must be under 3 MB.");
      return;
    }
    const { dataBase64, mimeType } = await fileToBase64(file);
    setImage({
      dataBase64,
      mimeType,
      previewUrl: URL.createObjectURL(file),
    });
    setFormError(null);
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setFormError("Give the coin a name first.");
      return;
    }
    if (!ticker.trim()) {
      setFormError("Give the coin a ticker first.");
      return;
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(creatorWallet.trim())) {
      setFormError("Creator wallet must be a full 0x address (42 characters).");
      return;
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(referrerWallet.trim())) {
      setFormError(
        "Platform referrer wallet must be a full 0x address (42 characters).",
      );
      return;
    }
    if (targetMcap.trim() && !(Number(targetMcap) > 0)) {
      setFormError("Target market cap must be a positive dollar amount.");
      return;
    }
    if (firstBuy.trim() && !(Number(firstBuy) >= 0)) {
      setFormError("First buy must be zero or more.");
      return;
    }
    setFormError(null);
    create.mutate();
  };

  return (
    <div className="space-y-12">
      {/* Launch intro */}
      <section>
        <div className="flex items-center justify-between gap-2">
          <span className="tag">Launch</span>
          <span className="status-live">● Live</span>
        </div>
        <h2 className="mt-4 font-[family-name:var(--font-display)] text-[13px] leading-relaxed text-[var(--accent)]">
          INSERT COIN<span className="px-blink">_</span>
        </h2>
        <p className="mt-4 max-w-xl font-[family-name:var(--font-serif)] text-[26px] font-light leading-snug">
          Name it, art it, back it — and launch a real Zora coin on Base.
        </p>
        <p className="mt-4 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          Fill in the coin, get a deploy pack with every parameter the
          pipeline needs — pool currency, calibrated starting market cap,
          creator and referrer wallets. You keep your keys: the deploy runs
          through the Pixelpad pipeline and the coin lands in your wallet.
        </p>
        <div className="mt-5 flex flex-wrap gap-2 text-[13px]">
          <span className="px-chip px-3 py-1.5 text-[var(--dim)]">
            1B supply
          </span>
          <span className="px-chip px-3 py-1.5 text-[var(--dim)]">
            10M creator cut
          </span>
          <span className="px-chip px-3 py-1.5 text-[var(--dim)]">
            Uniswap V4 pool
          </span>
          <span className="px-chip px-3 py-1.5 text-[var(--dim)]">
            Sniper tax built in
          </span>
        </div>
        <p className="mt-5 text-[15px] leading-relaxed">
          Launch fee: <strong className="text-[var(--accent)]">$0.50 flat</strong>,
          paid in ETH in the launch flow — plus normal Base gas. No cut of
          your supply, no hidden charges.
        </p>
        <div className="term mt-6" aria-label="Launch constants">
          <div className="text-[var(--dim)]">pack / constants</div>
          <div>
            <span className="text-[var(--yellow)]">$</span> supply 1,000,000,000
            · creator cut 10,000,000 · pool Uniswap V4 on Base
          </div>
          <div>
            <span className="text-[var(--green)]">✓</span> referrer set at
            creation — 0.20% of volume to the pad, forever
          </div>
          <div>
            <span className="text-[var(--green)]">✓</span> you sign with your
            own wallet — Pixelpad never holds keys
          </div>
        </div>
      </section>

      {/* The form */}
      <form onSubmit={onSubmit} className="px-panel space-y-5 p-6 sm:p-8">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="launch-name" className="mb-1 block text-sm font-medium">
              Coin name
            </label>
            <input
              id="launch-name"
              className="px-input"
              placeholder="FUNNY MONEY"
              maxLength={60} required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="launch-ticker" className="mb-1 block text-sm font-medium">
              Ticker
            </label>
            <input
              id="launch-ticker"
              className="px-input"
              placeholder="BAGS"
              maxLength={12} required
              value={ticker}
              onChange={(e) => setTicker(e.target.value.toUpperCase())}
            />
          </div>
        </div>

        <div>
          <label htmlFor="launch-desc" className="mb-1 block text-sm font-medium">
            Description
          </label>
          <textarea
            id="launch-desc"
            className="px-input min-h-20"
            placeholder="What is this coin? One or two lines, in your voice."
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div>
          <label htmlFor="launch-art" className="mb-1 block text-sm font-medium">
            Coin art
          </label>
          <div className="flex items-center gap-3">
            {image ? (
              <img
                src={image.previewUrl}
                alt="Coin art preview"
                width={56}
                height={56}
                style={{
                  width: 56,
                  height: 56,
                  objectFit: "cover",
                  imageRendering: "pixelated",
                }}
              />
            ) : (
              <CoinArt imageUrl={null} seed={ticker || name || "pixelpad"} size={56} alt="" />
            )}
            <input
              id="launch-art"
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              aria-label="Upload coin art"
              className="min-w-0 flex-1 text-sm text-[var(--dim)]"
              onChange={(e) => void onImage(e)}
            />
          </div>
          <p className="mt-1 text-xs text-[var(--dim)]">
            PNG, JPG, WEBP or GIF, under 3 MB. Square art reads best. No art
            yet? The coin gets a pixel identicon until you add one.
          </p>
        </div>

        <fieldset>
          <legend className="mb-2 text-sm font-medium">Backing currency</legend>
          <div className="space-y-2">
            {BACKING_OPTIONS.map((opt) => (
              <label
                key={opt.value}
                className="px-chip flex cursor-pointer items-start gap-3 px-4 py-3"
                style={
                  backing === opt.value
                    ? { borderColor: "var(--accent)", background: "var(--surface-alt)" }
                    : undefined
                }
              >
                <input
                  type="radio"
                  name="backing-currency"
                  value={opt.value}
                  checked={backing === opt.value}
                  onChange={() => setBacking(opt.value)}
                  className="mt-1 h-4 w-4 shrink-0"
                />
                <span>
                  <span className="block text-sm font-semibold">{opt.label}</span>
                  <span className="block text-xs text-[var(--dim)]">{opt.blurb}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="launch-mcap" className="mb-1 block text-sm font-medium">
              Target starting market cap (USD)
            </label>
            <input
              id="launch-mcap"
              className="px-input"
              inputMode="decimal"
              placeholder="5000"
              type="number" min={1} max={10000000}
              value={targetMcap}
              onChange={(e) => setTargetMcap(e.target.value)}
            />
            <p className="mt-1 text-xs text-[var(--dim)]">
              The pipeline calibrates the starting tick to land here — no
              $30M phantom launches.
            </p>
          </div>
          <div>
            <label htmlFor="launch-firstbuy" className="mb-1 block text-sm font-medium">
              Verified first buy (USD)
            </label>
            <input
              id="launch-firstbuy"
              className="px-input"
              inputMode="decimal"
              placeholder="5"
              type="number" min={0} max={100000}
              value={firstBuy}
              onChange={(e) => setFirstBuy(e.target.value)}
            />
            <p className="mt-1 text-xs text-[var(--dim)]">
              A small buy right after deploy proves the price is real.
            </p>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="launch-creator" className="mb-1 block text-sm font-medium">
              Creator / payout wallet
            </label>
            <input
              id="launch-creator"
              className="px-input font-mono text-xs"
              maxLength={42} required
              value={creatorWallet}
              onChange={(e) => setCreatorWallet(e.target.value)}
            />
            <p className="mt-1 text-xs text-[var(--dim)]">
              Owns the coin and receives the 10M cut + 0.50% creator rewards.
            </p>
            {wallet.account ? (
              <button
                type="button"
                className="mt-2 font-mono text-[11px] text-[var(--accent2)] underline"
                onClick={() => setCreatorWallet(wallet.account ?? "")}
              >
                Use connected wallet ({shortAddr(wallet.account)})
              </button>
            ) : (
              <button
                type="button"
                className="mt-2 font-mono text-[11px] text-[var(--accent2)] underline"
                onClick={wallet.openConnect}
              >
                Connect a wallet to use its address
              </button>
            )}
          </div>
          <div>
            <label htmlFor="launch-referrer" className="mb-1 block text-sm font-medium">
              Platform referrer wallet
            </label>
            <input
              id="launch-referrer"
              className="px-input font-mono text-xs"
              maxLength={42} required
              value={referrerWallet}
              onChange={(e) => setReferrerWallet(e.target.value)}
            />
            <p className="mt-1 text-xs text-[var(--dim)]">
              Earns 0.20% of all volume on this coin, forever. Prefilled
              with the Pixelpad platform wallet — change it to any 0x
              address.
            </p>
          </div>
        </div>

        {formError && (
          <p role="alert" className="text-sm font-medium text-[var(--red)]">
            {formError}
          </p>
        )}

        <div className="flex items-center justify-between px-1 py-1 text-[15px]">
          <span>Launch fee (paid in ETH at deploy)</span>
          <strong className="text-[var(--accent)]">$0.50</strong>
        </div>
        <div className="flex items-center justify-between px-1 py-1 text-[15px]">
          <span>Base network gas</span>
          <strong>at cost, usually cents</strong>
        </div>

        <button
          type="submit"
          disabled={create.isPending}
          className="btn-accent w-full px-4 py-4 text-[15px] disabled:opacity-60"
        >
          {create.isPending ? "Pressing…" : "Build my launch pack"}
        </button>
        <p className="text-xs leading-relaxed text-[var(--dim)]">
          This prepares the launch — nothing is deployed, signed or charged
          here. The $0.50 fee is collected in ETH as part of the launch flow
          when the pack goes to the deploy pipeline, which double-checks the
          tick math and the implied market cap before anything is broadcast.
        </p>
      </form>

      {/* What the $0.50 includes — the decided promo bundle */}
      <section>
        <span className="tag">Included</span>
        <h3 className="mt-3 font-[family-name:var(--font-serif)] text-2xl font-medium leading-snug">
          What your $0.50 includes
        </h3>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed">
          Every launch opens with a <strong>$0.50 trade</strong> built
          into the fee — the chart starts live, never empty.
        </p>
        <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          That opening trade is part of the deploy itself — calibrated
          starting price, pool creation, and a verified first trade check.
        </p>
      </section>

      {justCreated && (
        <section className="px-panel p-6 sm:p-8" aria-live="polite">
          <h3 className="font-[family-name:var(--font-serif)] text-2xl font-medium leading-snug text-[var(--green)]">
            Pack ready: {justCreated.launch.name} ($
            {justCreated.launch.ticker})
          </h3>
          <p className="mt-2 text-[15px] text-[var(--dim)]">
            Saved to My Coins below. Copy the pack or download it, then hand
            it to the pipeline to deploy.
          </p>
          <PackButtons
            launch={justCreated.launch}
            packJson={justCreated.packJson}
          />
        </section>
      )}

      {/* My coins */}
      <section>
        <span className="tag">Yours</span>
        <h3 className="mt-3 font-[family-name:var(--font-serif)] text-2xl font-medium">
          My coins
        </h3>
        {launches.isPending && (
          <p className="mt-3 text-sm text-[var(--dim)]">Loading your launches…</p>
        )}
        {launches.error && (
          <p className="mt-3 text-sm text-[var(--red)]">
            Couldn't load launches: {String(launches.error)}
          </p>
        )}
        {launches.data && launches.data.launches.length === 0 && (
          <div className="mt-4 px-panel p-6 sm:p-8">
            <p className="text-[15px] leading-relaxed text-[var(--dim)]">
              No launches yet. Build your first pack above — it lands here
              as a draft you can prep, copy and deploy when you're ready.
            </p>
          </div>
        )}
        <div className="mt-4 space-y-4">
          {launches.data?.launches.map((l) => (
            <LaunchCard key={l.id} launch={l} />
          ))}
        </div>
      </section>
    </div>
  );
}

function PackButtons({
  launch,
  packJson,
}: {
  launch: Launch;
  packJson?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [fetchedPack, setFetchedPack] = useState<string | null>(null);
  const pack = packJson ?? fetchedPack;

  const ensurePack = async (): Promise<string | null> => {
    if (pack) return pack;
    const res = await launchApi.pack(launch.id);
    setFetchedPack(res.packJson);
    return res.packJson;
  };

  return (
    <div className="mt-4 flex flex-wrap gap-2">
      <button
        type="button"
        className="btn-accent px-4 py-2 text-[13px]"
        onClick={async () => {
          const p = await ensurePack();
          if (p && (await copyText(p))) {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          }
        }}
      >
        {copied ? "Copied ✓" : "Copy pack"}
      </button>
      <button
        type="button"
        className="btn-ghost px-4 py-2 text-[13px]"
        onClick={async () => {
          const p = await ensurePack();
          if (p) downloadJson(`pixelpad-${launch.ticker.toLowerCase()}-pack.json`, p);
        }}
      >
        Download JSON
      </button>
    </div>
  );
}

function DeployStepIcon({ state }: { state: "pending" | "active" | "done" | "failed" }) {
  const style: Record<string, { color: string }> = {
    done: { color: "var(--green)" },
    active: { color: "var(--yellow)" },
    failed: { color: "var(--red)" },
    pending: { color: "var(--dim)" },
  };
  const mark =
    state === "done" ? "✓" : state === "active" ? "…" : state === "failed" ? "✕" : "○";
  return (
    <span aria-hidden className="font-mono text-xs font-bold" style={style[state]}>
      {mark}
    </span>
  );
}

function isSendingPhase(phase: DeployPhase): boolean {
  return (
    phase === "sending-fee" ||
    phase === "sending-deploy" ||
    phase === "sending-buy"
  );
}

// User-signed deploy: the visitor's wallet signs the CoinFactory
// create, so the coin lands on THEIR profile — the 10M creator cut
// and the 0.50% creator rewards go to them, and the platform
// referrer is set explicitly at creation. Three signatures, in
// order: the $0.50 launch fee (ETH), the factory deploy (value 0),
// the $0.50 opening buy. The signing flow lives in
// lib/deploy-user-signed.ts; the deploy template itself is built
// server-side by POST /api/deploy-template (see
// USER_SIGNED_DEPLOY_PLAN.md) — that route is the last piece
// before this panel can fire a real deploy.
function UserSignedDeployPanel({
  launch,
  onDeployed,
}: {
  launch: Launch;
  onDeployed: (coinAddress: string, deployTxHash: string) => void;
}) {
  const wallet = useWallet();
  const account = wallet.account;
  const { state, start } = useUserSignedDeploy({ launch, onDeployed });
  const phase = state.phase;

  const busy =
    phase !== "idle" && phase !== "failed" && phase !== "deployed";
  const sending = isSendingPhase(phase);
  const creatorMismatch =
    !!account &&
    launch.creatorWallet.toLowerCase() !== account.toLowerCase();
  const appMatch = matchWalletApp(wallet.peerWalletName);
  const walletAppName =
    appMatch?.name ?? wallet.peerWalletName ?? "your wallet";
  const firstBuyUsd = state.template?.firstBuyUsd ?? FIRST_BUY_USD;

  return (
    <div
      className="mt-5 space-y-4 pt-5"
      style={{ borderTop: "1px solid var(--border)" }}
    >
      <div className="flex items-baseline justify-between gap-3">
        <h4 className="font-[family-name:var(--font-serif)] text-lg font-medium">
          Deploy from your wallet
        </h4>
        {phase === "deployed" ? (
          <span className="status-live">● DEPLOYED</span>
        ) : (
          <span className="status-planned">○ PROTOTYPE</span>
        )}
      </div>
      <p className="text-[13px] leading-relaxed text-[var(--dim)]">
        Your wallet signs the deploy — the coin lands on your profile
        with the 10M creator cut and the 0.50% creator rewards, and
        the referrer ({shortAddr(launch.referrerWallet)}, 0.20% of
        volume forever) is set at creation and can&apos;t change
        later. Pixelpad never holds your keys. Three signatures: the
        $0.50 fee, the deploy itself, then the $0.50 opening buy.
      </p>

      <div
        className="space-y-2 p-4 font-mono text-xs leading-relaxed sm:p-5"
        style={{
          border: "1px solid var(--border)",
          borderRadius: 10,
          background: "var(--ink)",
        }}
      >
        <div className="flex justify-between gap-3">
          <span className="text-[var(--dim)]">CREATOR / PAYOUT</span>
          <span>{account ? shortAddr(account) : "connect a wallet"}</span>
        </div>
        <div className="flex justify-between gap-3">
          <span className="text-[var(--dim)]">PLATFORM REFERRER</span>
          <span>{shortAddr(launch.referrerWallet)}</span>
        </div>
        <div className="flex justify-between gap-3">
          <span className="text-[var(--dim)]">POOL</span>
          <span>
            {launch.backingCurrency === "CC_8BITKID"
              ? "$8bitkid CC"
              : launch.backingCurrency}
            {" · Uniswap V4"}
          </span>
        </div>
        <div className="flex justify-between gap-3">
          <span className="text-[var(--dim)]">LAUNCH FEE</span>
          <span>${LAUNCH_FEE_USD.toFixed(2)} in ETH + gas</span>
        </div>
        <div className="flex justify-between gap-3">
          <span className="text-[var(--dim)]">OPENING BUY</span>
          <span>${firstBuyUsd.toFixed(2)}</span>
        </div>
        {state.template && (
          <>
            <div className="flex justify-between gap-3">
              <span className="text-[var(--dim)]">PREDICTED COIN</span>
              <span className="break-all">
                {shortAddr(state.template.predictedCoinAddress)}
              </span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-[var(--dim)]">IMPLIED START MCAP</span>
              <span>
                ${state.template.impliedMarketCapUsd.toFixed(2)}
              </span>
            </div>
          </>
        )}
      </div>

      {creatorMismatch && (
        <p role="alert" className="text-sm font-medium leading-relaxed text-[var(--yellow)]">
          This pack names {shortAddr(launch.creatorWallet)} as creator,
          but your connected wallet is {shortAddr(account ?? "")}. The
          deploy signs as the creator — delete this pack and rebuild
          it with the connected wallet, or connect the wallet the pack
          names.
        </p>
      )}

      {(phase === "idle" || phase === "failed") && !creatorMismatch && (
        <>
          {!account && (
            <button
              type="button"
              onClick={wallet.openConnect}
              className="btn-accent w-full px-4 py-3.5 text-[15px]"
            >
              Connect wallet to deploy
            </button>
          )}
          {account && !wallet.onBase && (
            <button
              type="button"
              onClick={() => void wallet.switchToBase()}
              className="btn-accent w-full px-4 py-3.5 text-[15px]"
            >
              Switch to Base to deploy
            </button>
          )}
          {account && wallet.onBase && (
            <button
              type="button"
              onClick={() => void start()}
              disabled={busy}
              className="btn-accent w-full px-4 py-4 text-[15px] disabled:opacity-60"
            >
              {phase === "failed"
                ? "Try the deploy again"
                : `Deploy $${launch.ticker} from your wallet`}
            </button>
          )}
          {state.templateServiceLive === false && (
            <p className="text-[13px] leading-relaxed text-[var(--dim)]">
              The deploy service isn&apos;t live yet — the signing flow
              above is ready, but the server route that builds the
              deploy template is still being wired up. Your pack is
              saved below; try again once it lands.
            </p>
          )}
        </>
      )}

      {(busy || phase === "deployed") && (
        <div className="space-y-2.5">
          {state.steps.map((step) => (
            <div
              key={step.id}
              className="flex items-start gap-3 text-sm"
            >
              <DeployStepIcon state={step.state} />
              <div className="min-w-0 flex-1">
                <span className="font-medium">{step.label}</span>
                {step.note && (
                  <span className="block text-xs text-[var(--dim)]">
                    {step.note}
                  </span>
                )}
                {step.txHash && (
                  <span className="block break-all font-mono text-[11px] text-[var(--dim)]">
                    TX{" "}
                    <a
                      className="text-[var(--accent2)] underline"
                      href={`https://basescan.org/tx/${step.txHash}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {step.txHash}
                    </a>
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {sending && (
        <div className="mt-2">
          <p className="font-mono text-xs text-[var(--dim)]">
            Waiting for your signature in {walletAppName}…
          </p>
          {wallet.via === "walletconnect" && (
            <>
              <p className="mt-2 max-w-xl text-[13px] leading-relaxed text-[var(--dim)]">
                The request was sent to {walletAppName} over
                WalletConnect. Tap the button to open the app — the
                approval is waiting inside it.
              </p>
              {appMatch ? (
                <button
                  type="button"
                  onClick={() => wallet.openWalletApp()}
                  className="btn-accent mt-3 w-full px-4 py-4 text-[15px]"
                >
                  Open {appMatch.name} to approve
                </button>
              ) : (
                <div className="mt-3 flex flex-col gap-2">
                  {WALLET_APP_LINKS.map((l) => (
                    <button
                      key={l.name}
                      type="button"
                      onClick={() => openInWalletApp(l.schemeHref)}
                      className="btn-accent px-4 py-3.5 text-[15px]"
                    >
                      Open {l.name} to approve
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {phase === "deployed" && state.coinAddress && (
        <div
          className="p-4 sm:p-5"
          style={{
            border: "1px solid var(--green)",
            borderRadius: 10,
            background: "var(--ink)",
          }}
          aria-live="polite"
        >
          <p className="font-[family-name:var(--font-serif)] text-xl font-medium text-[var(--green)]">
            Launched ✓
          </p>
          <p className="mt-2 text-[15px] leading-relaxed">
            {launch.name} (${launch.ticker}) is live — the coin is
            yours, on your profile.
            {state.firstBuyReceived !== null &&
              ` The opening buy landed ${state.firstBuyReceived.toLocaleString("en-US", { maximumFractionDigits: 2 })} $${launch.ticker}.`}
          </p>
          <p className="mt-2 break-all font-mono text-[11px]">
            <a
              className="text-[var(--accent2)] underline"
              href={`https://zora.co/coin/base:${state.coinAddress}`}
              target="_blank"
              rel="noreferrer"
            >
              {state.coinAddress}
            </a>
          </p>
          {state.deployTxHash && (
            <p className="mt-1 break-all font-mono text-[11px] text-[var(--dim)]">
              DEPLOY TX{" "}
              <a
                className="text-[var(--accent2)] underline"
                href={`https://basescan.org/tx/${state.deployTxHash}`}
                target="_blank"
                rel="noreferrer"
              >
                {state.deployTxHash}
              </a>
            </p>
          )}
        </div>
      )}

      {state.error && (
        <p role="alert" className="text-sm font-medium text-[var(--red)]">
          {state.error}
        </p>
      )}
    </div>
  );
}

function LaunchCard({ launch }: { launch: Launch }) {
  const queryClient = useQueryClient();
  const [contract, setContract] = useState("");
  const [txHash, setTxHash] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const update = useMutation({
    mutationFn: async (args: {
      status?: "draft" | "ready" | "launched";
      contractAddress?: string | null;
      txHash?: string | null;
    }) => launchApi.update({ id: launch.id, ...args }),
    onSuccess: (res) => {
      if (!res.ok && res.message) setNotice(res.message);
      else setNotice(null);
      void queryClient.invalidateQueries({ queryKey: ["launches"] });
      void queryClient.invalidateQueries({ queryKey: ["feed"] });
    },
    onError: (e) => setNotice(e instanceof Error ? e.message : String(e)),
  });

  const del = useMutation({
    mutationFn: async () => launchApi.remove(launch.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["launches"] });
    },
    onError: (e) => setNotice(e instanceof Error ? e.message : String(e)),
  });

  const statusStyle =
    launch.status === "launched"
      ? { color: "var(--green)", borderColor: "var(--green)" }
      : launch.status === "ready"
        ? { color: "var(--yellow)", borderColor: "var(--yellow)" }
        : { color: "var(--dim)", borderColor: "var(--border)" };

  return (
    <article className="px-panel p-6 sm:p-7">
      <div className="flex items-start gap-4">
        <div className="shrink-0 overflow-hidden rounded-[10px]" style={{ border: "1px solid var(--border)" }}>
          <CoinArt
            imageUrl={launch.imageUrl}
            seed={launch.contractAddress ?? launch.ticker}
            size={56}
            alt={`${launch.name} art`}
          />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h4 className="min-w-0 truncate font-[family-name:var(--font-serif)] text-[22px] font-medium leading-tight">
              {launch.name}{" "}
              <span className="font-mono text-xs text-[var(--accent2)]">${launch.ticker}</span>
            </h4>
            <span
              className="px-chip px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em]"
              style={statusStyle}
            >
              {launch.status}
            </span>
          </div>
          <p className="mt-1.5 text-[13px] text-[var(--dim)]">
            Backed by{" "}
            {launch.backingCurrency === "CC_8BITKID"
              ? "$8bitkid CC"
              : launch.backingCurrency}
            {launch.targetMcapUsd != null &&
              ` · target mcap ${fmtUsd(launch.targetMcapUsd)}`}
            {launch.firstBuyUsd != null &&
              ` · first buy ${fmtUsd(launch.firstBuyUsd)}`}
            {" · "}
            {timeAgo(launch.createdAt)}
          </p>
          <p className="mt-1 break-all font-mono text-[11px] text-[var(--dim)]">
            creator {shortAddr(launch.creatorWallet)} · referrer{" "}
            {shortAddr(launch.referrerWallet)}
          </p>
          {launch.contractAddress && (
            <p className="mt-1 break-all font-mono text-[11px]">
              <a
                className="text-[var(--accent2)] underline"
                href={`https://zora.co/coin/base:${launch.contractAddress}`}
                target="_blank"
                rel="noreferrer"
              >
                {launch.contractAddress}
              </a>
            </p>
          )}
        </div>
      </div>

      <PackButtons launch={launch} />

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {launch.status === "draft" && (
          <button
            type="button"
            className="btn-ghost px-4 py-2 text-[13px]"
            disabled={update.isPending}
            onClick={() => update.mutate({ status: "ready" })}
          >
            Mark ready
          </button>
        )}
        {launch.status === "ready" && (
          <button
            type="button"
            className="btn-ghost px-4 py-2 text-[13px]"
            disabled={update.isPending}
            onClick={() => update.mutate({ status: "draft" })}
          >
            Back to draft
          </button>
        )}
        {confirmDelete ? (
          <>
            <button
              type="button"
              className="px-btn px-4 py-2 text-[13px] text-[var(--red)]"
              style={{ borderColor: "var(--red)" }}
              disabled={del.isPending}
              onClick={() => del.mutate()}
            >
              Confirm delete
            </button>
            <button
              type="button"
              className="btn-ghost px-4 py-2 text-[13px]"
              onClick={() => setConfirmDelete(false)}
            >
              Keep it
            </button>
          </>
        ) : (
          <button
            type="button"
            className="px-btn bg-transparent px-4 py-2 text-[13px] text-[var(--red)]"
            onClick={() => setConfirmDelete(true)}
          >
            Delete
          </button>
        )}
      </div>

      {launch.status !== "launched" && !launch.contractAddress && (
        <UserSignedDeployPanel
          launch={launch}
          onDeployed={(coinAddress, txHash) =>
            update.mutate({
              status: "launched",
              contractAddress: coinAddress,
              txHash: txHash ? txHash : null,
            })
          }
        />
      )}

      {launch.status !== "launched" && (
        <div
          className="mt-5 space-y-2.5 pt-5"
          style={{ borderTop: "1px solid var(--border)" }}
        >
          <label htmlFor={`contract-${launch.id}`} className="block text-sm font-medium">
            Deployed? Link the coin
          </label>
          <input
            id={`contract-${launch.id}`}
            className="px-input font-mono text-xs"
            placeholder="0x… contract address"
            maxLength={42}
            value={contract}
            onChange={(e) => setContract(e.target.value)}
          />
          <input
            id={`tx-${launch.id}`}
            className="px-input font-mono text-xs"
            placeholder="0x… deploy tx hash (optional)"
            aria-label="Deploy transaction hash"
            maxLength={66}
            value={txHash}
            onChange={(e) => setTxHash(e.target.value)}
          />
          <button
            type="button"
            className="btn-accent px-4 py-2.5 text-[13px] disabled:opacity-60"
            disabled={update.isPending || !/^0x[0-9a-fA-F]{40}$/.test(contract.trim())}
            onClick={() =>
              update.mutate({
                status: "launched",
                contractAddress: contract.trim(),
                txHash: txHash.trim() ? txHash.trim() : null,
              })
            }
          >
            {update.isPending ? "Verifying on Zora…" : "Mark launched"}
          </button>
          <p className="text-xs text-[var(--dim)]">
            The address is checked against Zora before it's accepted — a
            launched coin joins the Pixelpad feed with live stats.
          </p>
        </div>
      )}

      {notice && (
        <p role="alert" className="mt-2 text-sm font-medium text-[var(--red)]">
          {notice}
        </p>
      )}
    </article>
  );
}

// ---------------------------------------------------------------------------
// Guide tab: how it works + the name lab
// ---------------------------------------------------------------------------

const NAME_OPTIONS = [
  {
    name: "Pixelpad",
    pitch: "The pad you launch pixels from. Clean, ownable, says exactly what it is.",
  },
  {
    name: "Insert Coin",
    pitch: "Pure arcade. Every launch is literally inserting a coin — the CTA writes itself.",
  },
  {
    name: "Press Start",
    pitch: "The two most nostalgic words in gaming. Broad beyond crypto, in a good way.",
  },
  {
    name: "Bitcade",
    pitch: "Bit + arcade, short and brandable. Leans retro-gaming over crypto.",
  },
  {
    name: "Pixelforge",
    pitch: "Coins are minted, forged. A little more serious, a little less playful.",
  },
] as const;

export function GuideView() {
  const queryClient = useQueryClient();
  const setup = useQuery({
    queryKey: ["setup"],
    queryFn: () => launchApi.getSetup(),
  });
  const pick = useMutation({
    mutationFn: async (name: (typeof NAME_OPTIONS)[number]["name"]) =>
      launchApi.setNamePick(name),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["setup"] }),
  });

  return (
    <div className="space-y-12">
      <section>
        <div className="flex items-baseline gap-3">
          <span className="tag">Guide</span>
          <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
            How a launch works
          </h2>
        </div>
        <div className="mt-8 space-y-10">
          <div>
            <div className="flex items-baseline gap-3">
              <span className="font-mono text-sm font-bold text-[var(--yellow)]">01</span>
              <h3 className="font-[family-name:var(--font-serif)] text-[22px] font-medium">Build the pack</h3>
              <span className="status-live">● Live</span>
            </div>
            <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
              Name, ticker, art, backing currency, target starting market
              cap. Pixelpad assembles every deploy parameter into one pack.
            </p>
            <div className="term mt-3">
              <div>
                <span className="text-[var(--yellow)]">$</span> build pack →
                name · ticker · art · pool currency · target mcap
              </div>
              <div>
                <span className="text-[var(--green)]">✓</span> nothing signed,
                nothing charged at this step
              </div>
            </div>
          </div>
          <div>
            <div className="flex items-baseline gap-3">
              <span className="font-mono text-sm font-bold text-[var(--yellow)]">02</span>
              <h3 className="font-[family-name:var(--font-serif)] text-[22px] font-medium">The pipeline deploys</h3>
              <span className="status-live">● Live</span>
            </div>
            <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
              The direct CoinFactory deploy — the same one behind PAD, BAGS
              and 8BITKID — calibrates the starting tick to your target
              market cap and refuses to broadcast if the implied price is
              off. You sign with your own wallet; Pixelpad never holds keys.
            </p>
            <div className="term mt-3">
              <div>
                <span className="text-[var(--yellow)]">$</span> deploy →
                CoinFactory · calibrated start tick · referrer set
              </div>
              <div>
                <span className="text-[var(--green)]">✓</span> aborts if the
                implied market cap misses the target
              </div>
            </div>
          </div>
          <div>
            <div className="flex items-baseline gap-3">
              <span className="font-mono text-sm font-bold text-[var(--yellow)]">03</span>
              <h3 className="font-[family-name:var(--font-serif)] text-[22px] font-medium">The coin is live</h3>
              <span className="status-live">● Live</span>
            </div>
            <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
              1B supply, 10M to you instantly, the rest seeding its own
              Uniswap V4 pool on Base. Every launch opens with a $0.50
              trade built into the fee — the chart starts live, never
              empty — and the coin shows up in the feed with live stats.
            </p>
            <div className="term mt-3">
              <div>
                <span className="text-[var(--yellow)]">$</span> opening trade
                $0.50 → first print on the chart
              </div>
              <div>
                <span className="text-[var(--green)]">✓</span> buyable on this
                site and on Zora from block one
              </div>
            </div>
          </div>
        </div>
      </section>

      <section>
        <div className="flex items-baseline gap-3">
          <span className="tag">Fees</span>
          <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
            Where the fee goes
          </h2>
        </div>
        <p className="mt-4 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          Launching costs a flat <strong className="text-[var(--text)]">$0.50</strong>,
          paid in ETH in the launch flow, plus Base gas at cost. After
          launch, every trade on a Zora coin pays a 1% fee, split by the
          Zora protocol — the split is fixed and Pixelpad can't take an
          extra cut. On a Pixelpad launch, the 1% goes:
        </p>
        <div className="mt-5">
          {[
            { n: "01", label: "Creator reward — to the creator's payout wallet", pct: "0.50%", pad: false },
            { n: "02", label: "Platform referrer — to Pixelpad, on all volume on the coin, forever (set at creation)", pct: "0.20%", pad: true },
            { n: "03", label: "Trade referral — to Pixelpad, only on trades made through this site", pct: "0.04%", pad: true },
            { n: "04", label: "Liquidity providers", pct: "0.20%", pad: false },
            { n: "05", label: "Zora protocol", pct: "0.05%", pad: false },
            { n: "06", label: "Doppler", pct: "0.01%", pad: false },
          ].map((row, i, arr) => (
            <div
              key={row.n}
              className="flex items-baseline justify-between gap-3 py-3"
              style={
                i < arr.length - 1
                  ? { borderBottom: "1px solid var(--border)" }
                  : undefined
              }
            >
              <span className="flex items-baseline gap-3 text-[15px]">
                <span className="font-mono text-xs font-bold text-[var(--yellow)]">
                  {row.n}
                </span>
                <span>{row.label}</span>
              </span>
              <strong
                className="shrink-0 font-mono"
                style={{ color: row.pad ? "var(--green)" : "var(--text)" }}
              >
                {row.pct}
              </strong>
            </div>
          ))}
        </div>
        <p className="mt-4 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          So Pixelpad earns two ways: the $0.50 launch fee, and referral
          slices of the protocol's own fee — 0.20% of all volume on coins
          launched here, plus 0.04% when a trade happens through this
          site. The 0.20% referrer is set once at creation and can't be
          changed later, which is why the referrer wallet field matters.
        </p>
      </section>

      <section>
        <div className="flex items-baseline gap-3">
          <span className="tag">Name lab</span>
          <h2 className="font-[family-name:var(--font-display)] text-[11px] leading-relaxed text-[var(--accent2)]">
            THE NAME LAB
          </h2>
        </div>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          Pixelpad is the working name. Pick a favorite — it sticks here
          until the final call is made.
        </p>
        <div className="mt-4 space-y-2.5">
          {NAME_OPTIONS.map((opt) => {
            const chosen = setup.data?.namePick === opt.name;
            return (
              <div
                key={opt.name}
                className="px-chip flex items-start justify-between gap-3 px-4 py-3"
                style={
                  chosen
                    ? { borderColor: "var(--accent)", background: "var(--surface-alt)" }
                    : undefined
                }
              >
                <div>
                  <div className="font-[family-name:var(--font-serif)] text-lg font-medium leading-snug">
                    {opt.name}
                  </div>
                  <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
                    {opt.pitch}
                  </p>
                </div>
                <button
                  type="button"
                  className="shrink-0 px-4 py-2 text-[13px]"
                  style={{
                    background: chosen ? "var(--text)" : "transparent",
                    color: chosen ? "var(--ink)" : "var(--text)",
                    border: chosen
                      ? "1px solid transparent"
                      : "1px solid var(--border)",
                    borderRadius: 999,
                    fontWeight: chosen ? 600 : 400,
                  }}
                  disabled={pick.isPending}
                  onClick={() => pick.mutate(opt.name)}
                  aria-pressed={chosen}
                >
                  {chosen ? "Your pick ★" : "Pick"}
                </button>
              </div>
            );
          })}
        </div>
        {pick.error && (
          <p role="alert" className="mt-2 text-sm text-[var(--red)]">
            Couldn't save that pick: {String(pick.error)}
          </p>
        )}
      </section>

      <section>
        <div className="flex items-baseline gap-3">
          <span className="tag">Status</span>
          <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
            Status board
          </h2>
        </div>
        <p className="mt-3 font-[family-name:var(--font-serif)] text-xl italic">
          Live, or planned. Never blurred.
        </p>
        <div className="mt-4">
          {[
            { label: "New Drops feed — live Zora data", live: true },
            { label: "My Circle — 101 curated creators in the feed", live: true },
            { label: "Creator archive — all 1,575 creators, browsable", live: true },
            { label: "Buying through this site — your wallet signs", live: true },
            { label: "Connect wallet — MetaMask, Coinbase Wallet, Rainbow, wallet-app browsers", live: true },
            { label: "WalletConnect — QR code, or open MetaMask / your wallet app to approve", live: true },
            { label: "Launch packs — full deploy parameters", live: true },
            { label: "Pipeline deploys — PAD, BAGS, 8BITKID ran on it", live: true },
            { label: "Referrer earnings — 0.20% on pad launches, 0.04% on site trades", live: true },
            { label: "User-signed deploys from the browser", live: false },
            { label: "Open public launches — access is curated for now", live: false },
            { label: "Final name — the lab above is still open", live: false },
          ].map((row, i, arr) => (
            <div
              key={row.label}
              className="flex items-center justify-between gap-3 py-3"
              style={
                i < arr.length - 1
                  ? { borderBottom: "1px solid var(--border)" }
                  : undefined
              }
            >
              <span className="text-[15px]">{row.label}</span>
              {row.live ? (
                <span className="status-live">● Live</span>
              ) : (
                <span className="status-planned">○ Planned</span>
              )}
            </div>
          ))}
        </div>
        <p className="mt-4 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          Coins are speculative and most go to zero. Pixelpad is a tool,
          not advice — nothing here is a promise about any coin.
        </p>
      </section>
    </div>
  );
}
