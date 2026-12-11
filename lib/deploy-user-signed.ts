"use client";

// User-signed deploy flow — the visitor's wallet signs the CoinFactory
// create, so the coin lands on THEIR profile, not the agent's.
//
// Architecture (why the pieces sit where they do):
//
//   · The deploy template (CoinFactory calldata + predicted coin
//     address + tick calibration) is built SERVER-SIDE by POST
//     /api/deploy-template — see USER_SIGNED_DEPLOY_PLAN.md for the
//     route contract. The template needs the Zora API key: the coins
//     SDK's createCoinCall goes through the key-gated Zora API, and
//     the IPFS uploader throws without a key ("API key is required
//     for metadata interactions"). The key must never reach the
//     browser. The server also verifies the template the way the
//     proven CLI pipeline does (deploy_pxlt_zora.mjs) before it
//     returns it.
//   · Everything after the template arrives runs in the browser
//     with the visitor's own wallet, following the BuyPanel's
//     proven patterns: direct Base RPC reads (never the
//     WalletConnect relay), explicit gas plans, session checks,
//     the delayed wallet bring-forward, a 90s signature timeout,
//     receipt polling, and balance-measured outcomes. No new
//     dependencies: no viem, no ethers, no Zora SDK in the browser
//     bundle — the template arrives as fully-encoded calldata, so
//     the browser only has to send it.
//
//   · The coin's creator, payout recipient and owner are all the
//     connected wallet: the template's `creator` is the signer's
//     address, so caller == payoutRecipient == creator. That is the
//     conservative reading of "creator = whoever signs the deploy"
//     (verified live on PXLT, where all three were the agent smart
//     wallet) — a "deploy for someone else" flow would need a
//     separate verification that payoutRecipient alone determines
//     creator attribution, so this flow does not offer it.
//
//   · Three wallet signatures, in order, each labeled in the UI:
//     (1) the $0.50 launch fee in ETH to the platform wallet,
//     (2) the factory deploy (value 0), (3) the $0.50 opening buy
//     of the new coin. Each step is resumable: a retry after a
//     failure picks up at the first incomplete step, and a deploy
//     whose receipt was lost is never re-signed — the flow checks
//     whether the predicted coin already exists on Zora first.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BASE_CHAIN_ID,
  BASE_CHAIN_ID_HEX,
  errText,
  useWallet,
  type EthProvider,
} from "../components/Wallet";

// ---------------------------------------------------------------------------
// Verified constants — from the proven CLI deploy pipeline
// (tools/deploy_pxlt_zora.mjs + pixelpad_test_launch_20261206_receipt.json
// and pixelpad_promo_launch_20261207_receipt.json).
// ---------------------------------------------------------------------------

// Zora CoinFactory on Base — the `to` of every deploy template call.
export const COIN_FACTORY =
  "0x777777751622c0d3258f214F9DF38E35BF45baF3";

// CoinCreatedV4 event topic0, keccak256 of
// "CoinCreatedV4(address,address,address,address,string,string,string,address,(address,address,uint24,int24,address),bytes32,string)".
// Recorded for a future log-parsing hardening; the flow verifies the
// deployed coin through /api/coin instead of parsing receipt logs.
export const COIN_CREATED_V4_TOPIC0 =
  "0x2de436107c2096e039c98bbcc3c5a2560583738ce15c234557eecb4d3221aa81";

// deploy(address,address[],string,string,string,bytes,address,address,bytes,bytes32)
// selector — informational; the template calldata is pre-encoded.
export const DEPLOY_SELECTOR = "0xa423ada1";

// Platform referrer — DECIDED by Neal, Fri 2026-12-11 ~09:18 EST:
// the agent smart wallet gets the 0.20% of all trading volume on
// every coin launched through Pixelpad, forever. Set once at
// creation; it can't change later.
export const DEFAULT_PLATFORM_REFERRER =
  "0xcc8f42fc616a08467216d26b74f66ace700f6684";

export const LAUNCH_FEE_USD = 0.5;
export const FIRST_BUY_USD = 0.5;

// The LOW starting-market-cap band the proven pipeline calibrates
// to and refuses to broadcast outside of ($100–$300 implied mcap).
export const LOW_MCAP_BAND_USD: [number, number] = [100, 300];

// Zora pool currency addresses (see lib/data.ts POOL_CURRENCIES).
export const POOL_CURRENCY_ADDRESSES = {
  ZORA: "0x1111111111166b7fe7bd91427724b487980afc69",
  WETH: "0x4200000000000000000000000000000000000006",
  CC_8BITKID: "0x76230ae5625b54f00c93e803ea8d8a987b5a7dc9",
} as const;

// ---------------------------------------------------------------------------
// Template contract — what POST /api/deploy-template returns.
// (Route TBD — see USER_SIGNED_DEPLOY_PLAN.md. The shape mirrors the
// proven pipeline's verified outputs so the client can check them.)
// ---------------------------------------------------------------------------

export interface DeployTemplate {
  launchId: number;
  // The single factory call, fully encoded: { to: CoinFactory,
  // data: deploy(...) calldata, value: "0" }.
  to: string;
  data: string;
  value: string;
  predictedCoinAddress: string;
  metadataUri: string;
  creator: string;
  payoutRecipient: string;
  platformReferrer: string;
  poolCurrency: { symbol: string; address: string };
  // Tick calibration, verified server-side the way the CLI pipeline
  // does it: implied mcap from tickLower[0] at the live pool-currency
  // USD price, inside the LOW band.
  impliedMarketCapUsd: number;
  startingMarketCap: string;
  feeUsd: number;
  feeRecipient: string;
  firstBuyUsd: number;
}

export type DeployStepId = "template" | "fee" | "deploy" | "buy" | "verify";

export type DeployPhase =
  | "idle"
  | "fetching-template"
  | "ready"
  | "sending-fee"
  | "fee-pending"
  | "sending-deploy"
  | "deploy-pending"
  | "sending-buy"
  | "buy-pending"
  | "verifying"
  | "deployed"
  | "failed";

export interface DeployStep {
  id: DeployStepId;
  label: string;
  state: "pending" | "active" | "done" | "failed";
  txHash: string | null;
  note: string | null;
}

export interface DeployState {
  phase: DeployPhase;
  template: DeployTemplate | null;
  steps: DeployStep[];
  coinAddress: string | null;
  deployTxHash: string | null;
  firstBuyReceived: number | null;
  error: string | null;
  // The template endpoint itself isn't live yet — the signing flow
  // is ready, the server route is the last piece.
  templateServiceLive: boolean | null;
}

const INITIAL_STEPS: DeployStep[] = [
  { id: "template", label: "Build deploy template", state: "pending", txHash: null, note: null },
  { id: "fee", label: "Pay $0.50 launch fee (ETH)", state: "pending", txHash: null, note: null },
  { id: "deploy", label: "Sign the factory deploy", state: "pending", txHash: null, note: null },
  { id: "buy", label: "$0.50 opening buy", state: "pending", txHash: null, note: null },
  { id: "verify", label: "Verify the coin on Zora", state: "pending", txHash: null, note: null },
];

// ---------------------------------------------------------------------------
// Direct Base RPC reads — same rule as the BuyPanel: over
// WalletConnect every provider.request is a relay message to the
// wallet app, and a backgrounded app never answers reads. Only
// eth_sendTransaction goes through the wallet provider.
// ---------------------------------------------------------------------------

const BASE_RPC_URL = "https://mainnet.base.org";
const RPC_TIMEOUT_MS = 10_000;
const SIGN_TIMEOUT_MS = 90_000;
const PREPARE_TIMEOUT_MS = 25_000;

let rpcSeq = 0;

async function rpcCall(method: string, params?: unknown): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetch(BASE_RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcSeq,
        method,
        params: params ?? [],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Base RPC answered HTTP ${res.status}`);
    const json = (await res.json()) as {
      result?: unknown;
      error?: { message?: string };
    };
    if (json.error) throw new Error(json.error.message ?? "Base RPC error");
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

function asHexQuantity(res: unknown): bigint | null {
  return typeof res === "string" && res.startsWith("0x") ? BigInt(res) : null;
}

async function ethBalance(owner: string): Promise<bigint | null> {
  try {
    return asHexQuantity(await rpcCall("eth_getBalance", [owner, "latest"]));
  } catch {
    return null;
  }
}

async function balanceOf(token: string, owner: string): Promise<bigint | null> {
  try {
    const data =
      "0x70a08231" + owner.slice(2).toLowerCase().padStart(64, "0");
    return asHexQuantity(
      await rpcCall("eth_call", [{ to: token, data }, "latest"]),
    );
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Gas planning — explicit limit + fee fields, so the wallet never has
// to guess (the failure that produced vague "tx fee issue" errors
// over WalletConnect). The deploy is heavy: the proven pipeline's
// factory deploy + pool init cost ~4.72M gas, so the fallback is
// 5.5M — an honest worst case for the balance check.
// ---------------------------------------------------------------------------

interface GasPlan {
  gas: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  costWei: bigint;
  estimated: boolean;
}

const FALLBACK_DEPLOY_GAS = 5_500_000n;
const FALLBACK_SWAP_GAS = 800_000n;

type FeeFields =
  | { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
  | { gasPrice: bigint };

async function planGas(
  tx: { from: string; to: string; data?: string; value: string },
  fallbackGas: bigint,
): Promise<GasPlan | null> {
  const estimateP = (async (): Promise<bigint | null> => {
    try {
      const est = asHexQuantity(await rpcCall("eth_estimateGas", [tx]));
      return est === null ? null : (est * 120n) / 100n + 5_000n;
    } catch {
      return null;
    }
  })();
  const feeP = (async (): Promise<FeeFields | null> => {
    try {
      const [blockRes, prioRes] = await Promise.all([
        rpcCall("eth_getBlockByNumber", ["latest", false]),
        rpcCall("eth_maxPriorityFeePerGas").catch(() => null),
      ]);
      const block = blockRes as { baseFeePerGas?: string } | null;
      const baseFee =
        block && typeof block.baseFeePerGas === "string"
          ? BigInt(block.baseFeePerGas)
          : null;
      if (baseFee === null) throw new Error("no base fee");
      const priority = asHexQuantity(prioRes) ?? 100_000n;
      return {
        maxFeePerGas: baseFee * 2n + priority,
        maxPriorityFeePerGas: priority,
      };
    } catch {
      try {
        const gasPrice = asHexQuantity(await rpcCall("eth_gasPrice"));
        if (gasPrice !== null) return { gasPrice };
      } catch {
        // No fee data at all.
      }
    }
    return null;
  })();
  const [gasEst, fee] = await Promise.all([estimateP, feeP]);
  if (fee === null) return null;
  const gas = gasEst ?? fallbackGas;
  const estimated = gasEst !== null;
  if ("gasPrice" in fee) {
    return { gas, gasPrice: fee.gasPrice, costWei: gas * fee.gasPrice, estimated };
  }
  return {
    gas,
    maxFeePerGas: fee.maxFeePerGas,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    costWei: gas * fee.maxFeePerGas,
    estimated,
  };
}

function withFeeFields(
  tx: Record<string, string>,
  plan: GasPlan,
): Record<string, string> {
  const out: Record<string, string> = { ...tx, gas: `0x${plan.gas.toString(16)}` };
  if (
    plan.maxFeePerGas !== undefined &&
    plan.maxPriorityFeePerGas !== undefined
  ) {
    out.maxFeePerGas = `0x${plan.maxFeePerGas.toString(16)}`;
    out.maxPriorityFeePerGas = `0x${plan.maxPriorityFeePerGas.toString(16)}`;
  } else if (plan.gasPrice !== undefined) {
    out.gasPrice = `0x${plan.gasPrice.toString(16)}`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Signing + receipts — the same discipline as the BuyPanel: the
// signature wait starts only at the moment eth_sendTransaction is
// actually dispatched, and it is capped so the panel can never sit
// on "waiting for your signature" forever.
// ---------------------------------------------------------------------------

class SignTimeout extends Error {
  constructor() {
    super("wallet signature request timed out");
    this.name = "SignTimeout";
  }
}

class PrepareTimeout extends Error {
  constructor() {
    super(
      "Checking your balance and the network fee took too long — the Base network didn't answer in time. Nothing was sent to your wallet.",
    );
    this.name = "PrepareTimeout";
  }
}

async function sendSignedTx(
  provider: EthProvider,
  tx: Record<string, string>,
): Promise<string> {
  const hash = (await Promise.race([
    provider.request({ method: "eth_sendTransaction", params: [tx] }),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new SignTimeout()), SIGN_TIMEOUT_MS);
    }),
  ])) as string;
  if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    throw new Error("The wallet didn't return a transaction hash.");
  }
  return hash;
}

interface TxReceipt {
  status?: string;
  logs?: unknown[];
}

async function waitForReceipt(
  hash: string,
  maxAttempts = 48,
): Promise<TxReceipt | null> {
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    try {
      const receipt = (await rpcCall("eth_getTransactionReceipt", [
        hash,
      ])) as TxReceipt | null;
      if (receipt) return receipt;
    } catch {
      // Keep polling — a failed read is not a failed transaction.
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Prices + quotes (public endpoints, no key)
// ---------------------------------------------------------------------------

async function fetchEthUsd(): Promise<number> {
  try {
    const res = await fetch("https://api.coinbase.com/v2/prices/ETH-USD/spot");
    const d = (await res.json()) as { data?: { amount?: string } };
    const p = d.data?.amount ? parseFloat(d.data.amount) : NaN;
    if (Number.isFinite(p) && p > 0) return p;
  } catch {
    // Fall through to GeckoTerminal.
  }
  const res = await fetch(
    `https://api.geckoterminal.com/api/v2/networks/base/tokens/${POOL_CURRENCY_ADDRESSES.WETH}`,
  );
  const d = (await res.json()) as {
    data?: { attributes?: { price_usd?: string | number | null } };
  };
  const p = Number(d.data?.attributes?.price_usd);
  if (Number.isFinite(p) && p > 0) return p;
  throw new Error("Couldn't get a live ETH price — try again in a moment.");
}

interface BuyQuote {
  ethUsd: number;
  ethAmount: number;
  amountInWei: string;
  expectedOut: number;
  minOut: number;
  slippage: number;
  callTarget: string;
  callData: string;
  callValueWei: string;
}

async function fetchBuyQuote(args: {
  address: string;
  usdAmount: number;
  sender: string;
}): Promise<BuyQuote> {
  const res = await fetch("/api/quote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const data = (await res.json().catch(() => null)) as
    | (BuyQuote & { error?: string })
    | null;
  if (!res.ok || !data || data.error) {
    throw new Error(data?.error ?? `Quote failed (HTTP ${res.status}).`);
  }
  return data;
}

// Does the coin exist on Zora yet? GET /api/coin returns the live
// detail on 200 and 404s ("Coin not found on Zora.") until the
// coin is indexed — the same indexing lag the proven pipeline hit
// seconds after the PXLT deploy.
async function coinExistsOnZora(address: string): Promise<boolean> {
  try {
    const res = await fetch(
      `/api/coin?address=${encodeURIComponent(address)}`,
    );
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Template fetch + client-side verification
// ---------------------------------------------------------------------------

export class TemplateServiceNotLive extends Error {
  constructor() {
    super(
      "The deploy service isn't live yet — the signing flow is ready, but the server route that builds the deploy template is still being wired up. Your pack is saved; try again once it lands.",
    );
    this.name = "TemplateServiceNotLive";
  }
}

async function fetchDeployTemplate(
  launchId: number,
  creator: string,
): Promise<DeployTemplate> {
  const res = await fetch("/api/deploy-template", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ launchId, creator }),
  });
  if (res.status === 404) throw new TemplateServiceNotLive();
  const data = (await res.json().catch(() => null)) as
    | (DeployTemplate & { error?: string })
    | null;
  if (!res.ok || !data || data.error) {
    throw new Error(data?.error ?? `Template failed (HTTP ${res.status}).`);
  }
  return data;
}

function isAddress(v: string | undefined): v is string {
  return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
}

// Client-side checks on the template, mirroring the CLI pipeline's
// step 3 (decode + verify) — the server has already done the deep
// verification; these are the cheap checks that must hold for the
// exact call the user is about to sign.
export function verifyTemplate(
  t: DeployTemplate,
  account: string,
  referrer: string,
): string | null {
  if (!isAddress(t.to) || t.to.toLowerCase() !== COIN_FACTORY.toLowerCase()) {
    return `The template doesn't target the Zora CoinFactory — refusing to sign.`;
  }
  if (t.value !== "0" && t.value !== "0x0") {
    return `The deploy call carries value (${t.value}) — the factory deploy takes value 0. Refusing to sign.`;
  }
  if (!t.data || !t.data.startsWith(DEPLOY_SELECTOR)) {
    return `The template calldata doesn't start with the deploy() selector — refusing to sign.`;
  }
  if (!isAddress(t.predictedCoinAddress)) {
    return `The template has no valid predicted coin address — refusing to sign.`;
  }
  if (t.creator.toLowerCase() !== account.toLowerCase()) {
    return `The template names a different creator (${t.creator}) than your connected wallet — refusing to sign.`;
  }
  if (t.payoutRecipient.toLowerCase() !== account.toLowerCase()) {
    return `The template pays the creator cut to ${t.payoutRecipient}, not your wallet — refusing to sign.`;
  }
  if (t.platformReferrer.toLowerCase() !== referrer.toLowerCase()) {
    return `The template sets a different platform referrer (${t.platformReferrer}) than the pack's ${referrer} — refusing to sign.`;
  }
  if (
    t.startingMarketCap === "LOW" &&
    (t.impliedMarketCapUsd < LOW_MCAP_BAND_USD[0] ||
      t.impliedMarketCapUsd > LOW_MCAP_BAND_USD[1])
  ) {
    return `The template's implied starting market cap ($${t.impliedMarketCapUsd.toFixed(2)}) is outside the $${LOW_MCAP_BAND_USD[0]}–$${LOW_MCAP_BAND_USD[1]} LOW band — refusing to sign.`;
  }
  if (
    typeof t.metadataUri !== "string" ||
    !t.metadataUri.startsWith("ipfs://")
  ) {
    return `The template's metadata URI doesn't look like an IPFS URI — refusing to sign.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The flow — one hook, three signed steps, resumable per step.
// ---------------------------------------------------------------------------

export interface LaunchLike {
  id: number;
  name: string;
  ticker: string;
  backingCurrency: "ZORA" | "WETH" | "CC_8BITKID";
  creatorWallet: string;
  referrerWallet: string;
  firstBuyUsd: number | null;
  targetMcapUsd: number | null;
}

export function useUserSignedDeploy(args: {
  launch: LaunchLike;
  onDeployed: (coinAddress: string, deployTxHash: string) => void;
}) {
  const { launch, onDeployed } = args;
  const wallet = useWallet();
  const provider = wallet.provider;
  const account = wallet.account;
  const mounted = useRef(true);
  const runId = useRef(0);
  // Completed-step memory, so a retry resumes instead of re-paying
  // or re-signing: fee / deploy / buy hashes, once set, are final.
  const doneRef = useRef<{
    feeTxHash: string | null;
    deployTxHash: string | null;
    buyTxHash: string | null;
  }>({ feeTxHash: null, deployTxHash: null, buyTxHash: null });

  const [state, setState] = useState<DeployState>({
    phase: "idle",
    template: null,
    steps: INITIAL_STEPS.map((s) => ({ ...s })),
    coinAddress: null,
    deployTxHash: null,
    firstBuyReceived: null,
    error: null,
    templateServiceLive: null,
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A different account invalidates everything prepared for the
  // previous one — the template names its creator, so it cannot
  // be reused across wallets.
  const lastAccount = useRef<string | null>(null);
  useEffect(() => {
    if (lastAccount.current !== account) {
      lastAccount.current = account;
      doneRef.current = { feeTxHash: null, deployTxHash: null, buyTxHash: null };
      setState({
        phase: "idle",
        template: null,
        steps: INITIAL_STEPS.map((s) => ({ ...s })),
        coinAddress: null,
        deployTxHash: null,
        firstBuyReceived: null,
        error: null,
        templateServiceLive: null,
      });
    }
  }, [account]);

  const setStep = useCallback(
    (id: DeployStepId, patch: Partial<DeployStep>) => {
      setState((s) => ({
        ...s,
        steps: s.steps.map((st) =>
          st.id === id ? { ...st, ...patch } : st,
        ),
      }));
    },
    [],
  );

  const setPhase = useCallback((phase: DeployPhase, error?: string | null) => {
    setState((s) => ({
      ...s,
      phase,
      error: error === undefined ? s.error : error,
    }));
  }, []);

  const start = useCallback(async () => {
    if (!provider || !account) return;
    const run = ++runId.current;
    const isCurrent = () => mounted.current && runId.current === run;
    setState((s) => ({ ...s, error: null }));
    try {
      // --- Guards: session, network, creator match -------------------
      if (wallet.via === "walletconnect") {
        const problem = wallet.checkSession();
        if (problem) {
          setPhase("failed", problem);
          return;
        }
      }
      if (!wallet.onBase) {
        setPhase(
          "failed",
          "Your wallet isn't on Base (chain 8453) — switch networks in your wallet, then try again.",
        );
        return;
      }
      // The signer IS the creator in this flow. A pack whose
      // creator wallet isn't the connected wallet can't deploy
      // from here — rebuild the pack with the connected wallet.
      if (
        launch.creatorWallet.toLowerCase() !== account.toLowerCase()
      ) {
        setPhase(
          "failed",
          `This pack names ${launch.creatorWallet} as creator, but your connected wallet is ${account}. The deploy signs as the creator — delete this pack and rebuild it with the connected wallet, or connect the wallet the pack names.`,
        );
        return;
      }

      // --- Step 1: template ------------------------------------------
      let template = state.template;
      if (!template) {
        setPhase("fetching-template");
        setStep("template", { state: "active" });
        try {
          template = await fetchDeployTemplate(launch.id, account);
        } catch (e) {
          if (e instanceof TemplateServiceNotLive) {
            setState((s) => ({ ...s, templateServiceLive: false }));
          }
          throw e;
        }
        if (!isCurrent()) return;
        const problem = verifyTemplate(
          template,
          account,
          launch.referrerWallet,
        );
        if (problem) throw new Error(problem);
        // The coin may already exist (a deploy whose receipt was
        // lost, or a retry after the deploy landed): never re-sign
        // the same factory call — the second deploy would revert.
        const alreadyLive = await coinExistsOnZora(
          template.predictedCoinAddress,
        );
        if (!isCurrent()) return;
        setState((s) => ({ ...s, template, templateServiceLive: true }));
        setStep("template", {
          state: "done",
          note: `Predicted ${template.predictedCoinAddress.slice(0, 10)}… · implied mcap $${template.impliedMarketCapUsd.toFixed(2)}`,
        });
        if (alreadyLive) {
          doneRef.current.deployTxHash = "already-deployed";
          setStep("deploy", {
            state: "done",
            note: "Coin already exists on Zora — skipping the deploy signature.",
          });
          const predicted = template.predictedCoinAddress;
          setState((s) => ({
            ...s,
            coinAddress: predicted,
          }));
        }
      }
      if (!template) throw new Error("No deploy template — try again.");
      const tpl = template;
      const feeRecipient = tpl.feeRecipient;
      const firstBuyUsd = tpl.firstBuyUsd ?? FIRST_BUY_USD;

      // --- Prepare: ETH price, fee in wei, balance + deploy gas ------
      setPhase("ready");
      const [ethUsd, bal] = await Promise.race([
        Promise.all([fetchEthUsd(), ethBalance(account)]),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new PrepareTimeout()), PREPARE_TIMEOUT_MS);
        }),
      ]);
      if (!isCurrent()) return;
      if (bal === null) {
        throw new Error(
          "Couldn't read your Base ETH balance — the network didn't answer. Nothing was sent to your wallet.",
        );
      }
      const feeWei = BigInt(
        Math.floor((tpl.feeUsd / ethUsd) * 1e18),
      );
      const deployPlan = await planGas(
        {
          from: account,
          to: tpl.to,
          data: tpl.data,
          value: "0x0",
        },
        FALLBACK_DEPLOY_GAS,
      );
      if (!isCurrent()) return;
      if (deployPlan === null) {
        throw new Error(
          "Couldn't plan the deploy gas — the Base network didn't answer. Nothing was sent to your wallet.",
        );
      }
      // Pre-deploy balance check: fee + worst-case deploy gas. The
      // $0.50 first buy is checked again after the deploy, once
      // its quote exists (the coin has to exist to be quoted).
      const needPreDeploy =
        (doneRef.current.feeTxHash ? 0n : feeWei) + deployPlan.costWei;
      if (doneRef.current.deployTxHash === null && bal < needPreDeploy) {
        throw new Error(
          `Not enough ETH on Base: the fee + deploy gas need ≈ ${(Number(needPreDeploy) / 1e18).toFixed(6)} ETH and your wallet holds ${(Number(bal) / 1e18).toFixed(6)} ETH. Add or bridge ETH to Base, then try again.`,
        );
      }

      // --- Step 2: launch fee ----------------------------------------
      if (!doneRef.current.feeTxHash) {
        setPhase("sending-fee");
        setStep("fee", { state: "active" });
        const feePlan = await planGas(
          { from: account, to: feeRecipient, value: `0x${feeWei.toString(16)}` },
          21_000n,
        );
        if (!isCurrent()) return;
        if (feePlan === null) {
          throw new Error("Couldn't plan the fee transfer — try again.");
        }
        const feeTx = withFeeFields(
          {
            from: account,
            to: feeRecipient,
            value: `0x${feeWei.toString(16)}`,
          },
          feePlan,
        );
        const feeHash = await dispatchWithBringForward(
          wallet,
          provider,
          feeTx,
          run,
          isCurrent,
        );
        if (!isCurrent()) return;
        doneRef.current.feeTxHash = feeHash;
        setStep("fee", { state: "done", txHash: feeHash });
        setPhase("fee-pending");
        const feeReceipt = await waitForReceipt(feeHash);
        if (!isCurrent()) return;
        if (feeReceipt === null) {
          throw new Error(
            `The fee transaction (${feeHash}) has no confirmation after two minutes — check it on Basescan before paying again.`,
          );
        }
        if (feeReceipt.status === "0x0") {
          throw new Error(
            "The fee transaction reverted on-chain — no fee was paid. Try again.",
          );
        }
      } else {
        setStep("fee", {
          state: "done",
          txHash:
            doneRef.current.feeTxHash === "already-deployed"
              ? null
              : doneRef.current.feeTxHash,
        });
      }

      // --- Step 3: factory deploy ------------------------------------
      if (!doneRef.current.deployTxHash) {
        setPhase("sending-deploy");
        setStep("deploy", { state: "active" });
        const deployTx = withFeeFields(
          {
            from: account,
            to: tpl.to,
            data: tpl.data,
            value: "0x0",
          },
          deployPlan,
        );
        const deployHash = await dispatchWithBringForward(
          wallet,
          provider,
          deployTx,
          run,
          isCurrent,
        );
        if (!isCurrent()) return;
        doneRef.current.deployTxHash = deployHash;
        setState((s) => ({ ...s, deployTxHash: deployHash }));
        setStep("deploy", { state: "done", txHash: deployHash });
        setPhase("deploy-pending");
        const deployReceipt = await waitForReceipt(deployHash);
        if (!isCurrent()) return;
        if (deployReceipt === null) {
          throw new Error(
            `The deploy transaction (${deployHash}) has no confirmation after two minutes — check it on Basescan before signing again. The coin may already exist; the flow re-checks that before any retry.`,
          );
        }
        if (deployReceipt.status === "0x0") {
          throw new Error(
            "The deploy transaction reverted on-chain — no coin was created. The template may be stale; rebuild the pack and try again.",
          );
        }
        setState((s) => ({
          ...s,
          coinAddress: tpl.predictedCoinAddress,
        }));
      } else if (doneRef.current.deployTxHash !== "already-deployed") {
        setStep("deploy", {
          state: "done",
          txHash: doneRef.current.deployTxHash,
        });
      }

      // --- Step 4: $0.50 opening buy ---------------------------------
      const coinAddress = tpl.predictedCoinAddress;
      if (!doneRef.current.buyTxHash) {
        setPhase("sending-buy");
        setStep("buy", { state: "active" });
        // The pool is seconds old and Zora may not quote it on the
        // first try — retry the quote a few times before failing.
        let quote: BuyQuote | null = null;
        let quoteError: string | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            quote = await fetchBuyQuote({
              address: coinAddress,
              usdAmount: firstBuyUsd,
              sender: account,
            });
            break;
          } catch (e) {
            quoteError = e instanceof Error ? e.message : String(e);
            await new Promise((r) => setTimeout(r, 10_000));
            if (!isCurrent()) return;
          }
        }
        if (!quote) {
          throw new Error(
            `The opening buy couldn't be quoted (${quoteError ?? "unknown error"}). The coin IS deployed — buy the first $0.50 from its coin page and the chart will still start live.`,
          );
        }
        const buyPlan = await planGas(
          {
            from: account,
            to: quote.callTarget,
            data: quote.callData,
            value: `0x${BigInt(quote.callValueWei).toString(16)}`,
          },
          FALLBACK_SWAP_GAS,
        );
        if (!isCurrent()) return;
        if (buyPlan === null) {
          throw new Error(
            "Couldn't plan the opening buy — the coin is deployed; buy the first $0.50 from its coin page.",
          );
        }
        const balAfterDeploy = await ethBalance(account);
        if (!isCurrent()) return;
        const needBuy = BigInt(quote.callValueWei) + buyPlan.costWei;
        if (balAfterDeploy !== null && balAfterDeploy < needBuy) {
          throw new Error(
            `Not enough ETH left for the opening buy: it needs ≈ ${(Number(needBuy) / 1e18).toFixed(6)} ETH and your wallet holds ${(Number(balAfterDeploy) / 1e18).toFixed(6)} ETH. The coin IS deployed — top up and buy the first $0.50 from its coin page.`,
          );
        }
        const before = await balanceOf(coinAddress, account);
        const buyTx = withFeeFields(
          {
            from: account,
            to: quote.callTarget,
            data: quote.callData,
            value: `0x${BigInt(quote.callValueWei).toString(16)}`,
          },
          buyPlan,
        );
        const buyHash = await dispatchWithBringForward(
          wallet,
          provider,
          buyTx,
          run,
          isCurrent,
        );
        if (!isCurrent()) return;
        doneRef.current.buyTxHash = buyHash;
        setStep("buy", { state: "done", txHash: buyHash });
        setPhase("buy-pending");
        const buyReceipt = await waitForReceipt(buyHash);
        if (!isCurrent()) return;
        if (buyReceipt === null) {
          throw new Error(
            `The opening buy (${buyHash}) has no confirmation after two minutes — check it on Basescan. The coin IS deployed either way.`,
          );
        }
        if (buyReceipt.status === "0x0") {
          throw new Error(
            "The opening buy reverted on-chain — no coins were bought. The coin IS deployed; buy the first $0.50 from its coin page.",
          );
        }
        const after = await balanceOf(coinAddress, account);
        if (after !== null && before !== null && after >= before) {
          setState((s) => ({
            ...s,
            firstBuyReceived: Number(after - before) / 1e18,
          }));
        } else {
          setState((s) => ({ ...s, firstBuyReceived: quote?.expectedOut ?? null }));
        }
      } else {
        setStep("buy", { state: "done", txHash: doneRef.current.buyTxHash });
      }

      // --- Step 5: verify on Zora ------------------------------------
      setPhase("verifying");
      setStep("verify", { state: "active" });
      let live = false;
      for (let i = 0; i < 12; i++) {
        if (await coinExistsOnZora(coinAddress)) {
          live = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 5_000));
        if (!isCurrent()) return;
      }
      if (live) {
        setStep("verify", {
          state: "done",
          note: "Coin live on Zora with live stats.",
        });
        setPhase("deployed");
        onDeployed(
          coinAddress,
          doneRef.current.deployTxHash === "already-deployed"
            ? ""
            : (doneRef.current.deployTxHash ?? ""),
        );
      } else {
        // Deployed on-chain, Zora just hasn't indexed it yet — the
        // same lag the proven pipeline hit seconds after PXLT. The
        // coin is live; the launch can be marked once Zora catches
        // up (the mark-launched check verifies against Zora too).
        setStep("verify", {
          state: "done",
          note: "On-chain, but Zora hasn't indexed it yet — usually seconds.",
        });
        setPhase("deployed");
        onDeployed(
          coinAddress,
          doneRef.current.deployTxHash === "already-deployed"
            ? ""
            : (doneRef.current.deployTxHash ?? ""),
        );
      }
    } catch (e) {
      if (!isCurrent()) return;
      const msg = errText(e);
      setState((s) => ({ ...s, error: msg }));
      setPhase("failed", msg);
      // Mark whichever step was active as failed so the checklist
      // shows where it stopped.
      setState((s) => ({
        ...s,
        steps: s.steps.map((st) =>
          st.state === "active" ? { ...st, state: "failed" } : st,
        ),
      }));
    }
  }, [provider, account, wallet, launch, state.template, onDeployed, setPhase, setStep]);

  return { state, start };
}

// Dispatch a transaction the BuyPanel way: the signature wait
// starts at dispatch, the wallet app is brought forward ~1.75s
// later (never in the same instant — an app switch that
// backgrounds this webview before the relay send completes can
// kill the request in transit), and the wait is capped at 90s.
async function dispatchWithBringForward(
  wallet: ReturnType<typeof useWallet>,
  provider: EthProvider,
  tx: Record<string, string>,
  _run: number,
  isCurrent: () => boolean,
): Promise<string> {
  let sendSettled = false;
  const sendPromise = provider.request({
    method: "eth_sendTransaction",
    params: [tx],
  }) as Promise<string>;
  console.info("[pixelpad-deploy] eth_sendTransaction dispatched", {
    via: wallet.via,
    pageVisible: document.visibilityState === "visible",
  });
  void sendPromise.then(
    () => {
      sendSettled = true;
      console.info("[pixelpad-deploy] relay send resolved");
    },
    (e) => {
      sendSettled = true;
      console.info("[pixelpad-deploy] relay send rejected:", errText(e));
    },
  );
  if (wallet.via === "walletconnect") {
    setTimeout(() => {
      if (
        !isCurrent() ||
        sendSettled ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      const opened = wallet.openWalletApp();
      console.info("[pixelpad-deploy] delayed wallet bring-forward", {
        opened,
        delayMs: 1750,
      });
    }, 1750);
  }
  const hash = (await Promise.race([
    sendPromise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new SignTimeout()), SIGN_TIMEOUT_MS);
    }),
  ])) as string;
  if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    throw new Error("The wallet didn't return a transaction hash.");
  }
  return hash;
}
