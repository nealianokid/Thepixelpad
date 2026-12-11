"use client";

// Buy panel for coin detail pages: the visitor buys the coin through
// the site with their OWN wallet. Non-custodial end to end — the
// server only fetches a quote (Zora's /quote endpoint, with Pixelpad
// set as trade referrer so the 0.04% trade referral accrues to the
// pad); the visitor's wallet signs and sends the swap, and the panel
// reads the buyer's token balance before/after to report what
// actually landed. The wallet comes from the shared WalletProvider
// (client/src/wallet.tsx): injected or WalletConnect — the panel
// just asks it to sign.
//
// Send flow (reworked 2026-12-09 after a $0.33 PAD buy whose
// signature prompt never appeared in MetaMask — nothing pending in
// the wallet, no notification): the old flow flipped to "waiting
// for your signature" the moment Buy was tapped, before the balance
// re-read and gas planning had even finished, and then handed
// eth_sendTransaction to the WalletConnect relay and waited forever
// — a relay request on its own does not surface in a backgrounded
// wallet app. Now the phases are honest: "preparing" covers the
// balance + gas work, "sending" (the signature wait) starts only
// at the moment eth_sendTransaction is actually dispatched, the
// dispatch brings the wallet app forward with its deep link, and
// the wait is capped — a wallet that never answers times out into
// a clear retry instead of hanging on the waiting message.
//
// Read path (reworked again 2026-12-09 after the owner's retest:
// "Preparing the trade" never finished — NETWORK FEE stuck on
// "estimating…", ETH ON BASE stuck on "…", nothing in MetaMask):
// the phase rework was honest, but the preparation itself still
// ran every read (balance, gas estimate, fee data) through
// provider.request — and over WalletConnect that is a relay
// message to the wallet app, which a backgrounded app simply
// never answers, so the reads never settled and the send was
// never reached. All chain reads now go DIRECT to a public Base
// RPC over HTTPS (see rpcCall below) with a hard per-call
// timeout; only eth_sendTransaction — the one call that needs a
// signature — goes through the wallet provider. A prepare whose
// reads fail or time out ends in a clear error with a retry,
// never in an endless "preparing…" or "estimating…".
//
// Signing hand-off, third pass (2026-12-10, after the owner
// reported wallet issues yet again, and a comparison against how
// AppKit-based dapps get this for free): three changes.
// (1) ORDERING — the wallet app is no longer brought forward in
// the same instant as the dispatch: if the app switch backgrounds
// this webview before the relay send completes, the request can
// die in transit and the wallet opens with nothing to sign. The
// transaction goes out first; the app-open follows ~1.75s later,
// and only while the request is still unanswered. (2) The SDK's
// own per-request deeplink is armed — wallet.tsx now records the
// WALLETCONNECT_DEEPLINK_CHOICE entry AppKit's modal would have
// written, so the sign client fires its requestId/sessionTopic
// link itself. (3) The waiting panel's primary control is one
// large tap-to-open button on the wallet's BARE native scheme
// (metamask://, no wc?uri= — that would propose a new session):
// a real user gesture is the only navigation iOS reliably honors
// out of a webview, and universal links merely load inside a
// WKWebView instead of resolving to the app, so the https anchor
// is gone from the signing state. Before dispatch, the session is
// checked for Base coverage (namespaces + chain), and the whole
// dispatch is console-logged (sent / resolved / which link fired
// / backgrounded or not) so the next failure is diagnosable.

import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { fmtUsd, shortAddr } from "./ui";
import {
WALLET_APP_LINKS,
errText,
matchWalletApp,
openInWalletApp,
useWallet,
type EthProvider,
} from "./Wallet";

// The quote shape returned by POST /api/quote (app/api/quote) — the
// standalone twin of the hosted app's getBuyQuote action.
interface BuyQuote {
  usdAmount: number;
  ethUsd: number;
  ethAmount: number;
  amountInWei: string;
  expectedOut: number;
  minOut: number;
  slippage: number;
  callTarget: string;
  callData: string;
  callValueWei: string;
  referrer: string;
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

const QUICK_AMOUNTS = ["0.50", "1", "5", "10"] as const;

function fmtTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  if (n >= 100) return Math.round(n).toLocaleString("en-US");
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

function fmtEth(n: number): string {
  if (!Number.isFinite(n)) return "—";
  return n.toFixed(6).replace(/0+$/, "").replace(/\.$/, ".0");
}

// ---------------------------------------------------------------------------
// Direct Base RPC reads. Plain HTTPS JSON-RPC to the public Base
// endpoint (the same one the WalletConnect provider is configured
// with as its rpcMap) — deliberately NOT provider.request: over
// WalletConnect every provider request is relayed to the wallet
// app, and a backgrounded app does not answer reads, so balance
// and fee promises never settle (the "preparing" hang). Only the
// signed eth_sendTransaction goes through the wallet. Each call
// carries a hard timeout so a stalled network fails fast and the
// panel can say so, instead of spinning forever.
// ---------------------------------------------------------------------------

const BASE_RPC_URL = "https://mainnet.base.org";
const RPC_TIMEOUT_MS = 10_000;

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

// balanceOf(owner) via a raw eth_call — no wallet library needed.
async function balanceOf(
  token: string,
  owner: string,
): Promise<bigint | null> {
  try {
    const data =
      "0x70a08231" + owner.slice(2).toLowerCase().padStart(64, "0");
    return asHexQuantity(
      await rpcCall("eth_call", [{ to: token, data }, "latest"]),
    );
  } catch {
    // Balance reads are best-effort; the quote stands in on failure.
  }
  return null;
}

// The account's native ETH balance on Base, in wei.
async function ethBalance(owner: string): Promise<bigint | null> {
  try {
    return asHexQuantity(await rpcCall("eth_getBalance", [owner, "latest"]));
  } catch {
    // Best-effort; a failed read just hides the balance line.
  }
  return null;
}

function fmtEthWei(wei: bigint): string {
  const neg = wei < 0n;
  const w = neg ? -wei : wei;
  const whole = w / 10n ** 18n;
  const frac = (w % 10n ** 18n)
    .toString()
    .padStart(18, "0")
    .slice(0, 6)
    .replace(/0+$/, "");
  const s = frac ? `${whole}.${frac}` : `${whole}`;
  return neg ? `-${s}` : s;
}

// Gas plan for the buy transaction: an explicit gas limit (estimate
// plus headroom) and explicit fee fields, so the wallet — WalletConnect
// relays especially — never has to guess. costWei is the worst-case
// network fee (gas × max fee) used by the balance check. When the
// estimate itself fails (it reverts when the balance can't cover the
// buy), fall back to a generous router-swap allowance so the balance
// check can still run and explain the problem in plain words.
interface GasPlan {
  gas: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  costWei: bigint;
  estimated: boolean;
}

const FALLBACK_SWAP_GAS = 800_000n;

type FeeFields =
  | { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
  | { gasPrice: bigint };

async function planGas(tx: {
  from: string;
  to: string;
  data: string;
  value: string;
}): Promise<GasPlan | null> {
  // The estimate and the fee data are independent reads — run them
  // in parallel so the whole plan is bounded by the slowest single
  // RPC call (each hard-capped by RPC_TIMEOUT_MS), never by a chain
  // of sequential waits.
  const estimateP = (async (): Promise<bigint | null> => {
    try {
      const est = asHexQuantity(await rpcCall("eth_estimateGas", [tx]));
      return est === null ? null : (est * 120n) / 100n + 5_000n;
    } catch {
      return null;
    }
  })();

  // Prefer EIP-1559 fields derived from the live base fee; fall back
  // to a legacy gasPrice when the fee calls aren't available.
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
        // No fee data at all — the plan is null and the caller
        // fails the prepare with a clear retry rather than sending
        // the wallet a transaction it has to fee-guess on its own.
      }
    }
    return null;
  })();

  const [gasEst, fee] = await Promise.all([estimateP, feeP]);
  if (fee === null) return null;
  const gas = gasEst ?? FALLBACK_SWAP_GAS;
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

type Phase =
  | "idle"
  | "quoted"
  // Balance re-read + gas planning — nothing has been sent to the
  // wallet yet, and the panel says so.
  | "preparing"
  // eth_sendTransaction has actually been dispatched; the signature
  // wait runs only from here, and only for SIGN_TIMEOUT_MS.
  | "sending"
  | "pending"
  | "done"
  | "failed";

// How long the panel waits for the wallet to answer a dispatched
// signature request before giving up with a retry. Generous enough
// for the user to switch apps, unlock, and review — finite, so the
// panel can never sit on "waiting for your signature" forever.
const SIGN_TIMEOUT_MS = 90_000;

class SignTimeout extends Error {
  constructor() {
    super("wallet signature request timed out");
    this.name = "SignTimeout";
  }
}

// Overall cap on the "preparing" phase (balance re-read + gas
// plan). Each RPC read already has its own timeout; this is the
// belt-and-braces bound that guarantees the phase ALWAYS ends —
// in a dispatch or in a clear, retryable error — and can never
// sit on "Preparing the trade…" the way the relay-read version
// did. The message is user-facing: errText surfaces it verbatim.
const PREPARE_TIMEOUT_MS = 25_000;

class PrepareTimeout extends Error {
  constructor() {
    super(
      "Checking your balance and the network fee took too long — the Base network didn't answer in time. Nothing was sent to your wallet; tap Buy to try again.",
    );
    this.name = "PrepareTimeout";
  }
}

export function BuyPanel({
  address,
  symbol,
  zoraUrl,
}: {
  address: string;
  symbol: string;
  zoraUrl: string;
}) {
  const wallet = useWallet();
  const provider: EthProvider | null = wallet.provider;
  const account = wallet.account;
  const onBase = wallet.onBase;
  const [usd, setUsd] = useState("0.50");
  const [quote, setQuote] = useState<BuyQuote | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [txHash, setTxHash] = useState<string | null>(null);
  // True once a signature wait has run out the clock — the panel
  // then offers the reconnect escape hatch next to the error.
  const [sendTimedOut, setSendTimedOut] = useState(false);
  const [received, setReceived] = useState<number | null>(null);
  const [receivedExact, setReceivedExact] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Base ETH balance (wei) and the gas plan for the current quote —
  // the pieces the old flow never checked, which is how a wallet with
  // too little Base ETH only found out from a vague wallet-side fee
  // error at signing time.
  const [ethBalWei, setEthBalWei] = useState<bigint | null>(null);
  const [gasPlan, setGasPlan] = useState<GasPlan | null>(null);
  // Whether the quote-time gas planning has finished (with a plan
  // or with none) — the fee line reads "estimating…" only while
  // this is false, never indefinitely.
  const [gasPlanSettled, setGasPlanSettled] = useState(true);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const balanceBefore = useRef<bigint | null>(null);

  // Diagnostics: while a signature wait is open, log every
  // background/foreground swing. A wait that only ever fails when
  // the page was backgrounded at (or right after) dispatch points
  // at the relay send dying with the webview; one that fails
  // foregrounded points at the wallet/session. Either way the next
  // failure report carries evidence instead of silence.
  useEffect(() => {
    if (phase !== "sending") return;
    const onVis = () => {
      console.info(
        "[pixelpad-buy] visibility while waiting for signature:",
        document.visibilityState,
      );
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [phase]);

  // A different account (or a disconnect) invalidates any quote
  // fetched for the previous one.
  const lastAccount = useRef<string | null>(null);
  useEffect(() => {
    if (lastAccount.current !== account) {
      lastAccount.current = account;
      setQuote(null);
      setPhase("idle");
      setTxHash(null);
      setSendTimedOut(false);
      setReceived(null);
      setEthBalWei(null);
      setGasPlan(null);
      setGasPlanSettled(true);
    }
  }, [account]);

  // Read the wallet's Base ETH balance whenever the connection (or
  // the network) changes, so the panel can show it and the buy can be
  // checked against it before anything is sent to the wallet.
  useEffect(() => {
    if (!account || !onBase) return;
    let cancelled = false;
    void (async () => {
      const bal = await ethBalance(account);
      if (!cancelled && mounted.current && bal !== null) setEthBalWei(bal);
    })();
    return () => {
      cancelled = true;
    };
  }, [account, onBase]);

  // Plan the gas for the quoted transaction as soon as a quote lands:
  // explicit limit + fee fields for the send, and a worst-case fee
  // figure for the balance check.
  useEffect(() => {
    if (!account || !quote) {
      setGasPlan(null);
      setGasPlanSettled(true);
      return;
    }
    setGasPlanSettled(false);
    let cancelled = false;
    void (async () => {
      const plan = await planGas({
        from: account,
        to: quote.callTarget,
        data: quote.callData,
        value: `0x${BigInt(quote.callValueWei).toString(16)}`,
      });
      if (!cancelled && mounted.current) {
        setGasPlan(plan);
        setGasPlanSettled(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [account, quote]);

  const quoteMutation = useMutation({
    mutationFn: async (args: { usdAmount: number; sender: string }) =>
      fetchBuyQuote({
        address,
        usdAmount: args.usdAmount,
        sender: args.sender,
      }),
    onSuccess: (q) => {
      setQuote(q);
      setPhase("quoted");
      setError(null);
    },
    onError: (e) => {
      setQuote(null);
      setPhase("idle");
      setError(e instanceof Error ? e.message : String(e));
    },
  });

  const requestQuote = () => {
    if (!account) return;
    const n = Number(usd);
    if (!Number.isFinite(n) || n < 0.1) {
      setError("Enter at least $0.10.");
      return;
    }
    if (n > 1000) {
      setError("Site buys are capped at $1,000 — use Zora for bigger buys.");
      return;
    }
    setError(null);
    setReceived(null);
    setTxHash(null);
    quoteMutation.mutate({ usdAmount: n, sender: account });
  };

  const waitForReceipt = async (hash: string) => {
    for (let i = 0; i < 48; i++) {
      await new Promise((r) => setTimeout(r, 2500));
      if (!mounted.current) return;
      let receipt: { status?: string } | null = null;
      try {
        // Receipt polling is a read like any other — direct RPC,
        // never the wallet relay (the user may still be inside the
        // wallet app at this point, which is exactly when relay
        // reads go unanswered).
        receipt = (await rpcCall("eth_getTransactionReceipt", [
          hash,
        ])) as { status?: string } | null;
      } catch {
        receipt = null;
      }
      if (!receipt) continue;
      if (receipt.status === "0x0") {
        setPhase("failed");
        setError(
          "The transaction reverted on-chain — no coins were bought. Re-quote and try again.",
        );
        return;
      }
      // Confirmed: measure what actually landed in the buyer's wallet.
      if (account) {
        const after = await balanceOf(address, account);
        const before = balanceBefore.current;
        if (after !== null && before !== null && after >= before) {
          setReceived(Number(after - before) / 1e18);
          setReceivedExact(true);
        } else if (quote) {
          setReceived(quote.expectedOut);
          setReceivedExact(false);
        }
        const balAfter = await ethBalance(account);
        if (mounted.current && balAfter !== null) setEthBalWei(balAfter);
      }
      setPhase("done");
      return;
    }
    setPhase("failed");
    setError(
      "Still no confirmation after two minutes — check the transaction on Basescan before buying again.",
    );
  };

  const busy =
    phase === "preparing" ||
    phase === "sending" ||
    phase === "pending" ||
    quoteMutation.isPending;

  // Total the wallet must hold for this buy: the trade value plus the
  // worst-case network fee from the gas plan. Null until both the
  // balance and the plan are known.
  const needWei =
    quote && gasPlan
      ? BigInt(quote.callValueWei) + gasPlan.costWei
      : null;
  const insufficient =
    ethBalWei !== null && needWei !== null && ethBalWei < needWei;

  // The wallet app on the other end of a WalletConnect session, for
  // the signature-wait hand-off: its name labels the "open the app"
  // controls, and its universal link is the gesture-safe way to
  // bring it forward while a request waits inside it.
  const appMatch = matchWalletApp(wallet.peerWalletName);
  const walletAppName =
    appMatch?.name ?? wallet.peerWalletName ?? "your wallet";

  // Monotonic send-attempt counter: a late answer from a superseded
  // dispatch (the user retried, or switched accounts) must not flip
  // the panel back into a state that no longer belongs to it.
  const sendAttempt = useRef(0);

  const buy = async () => {
    if (!provider || !account || !quote) return;
    const attempt = ++sendAttempt.current;
    setError(null);
    setSendTimedOut(false);
    // Preparation first — fresh balance + gas plan. Nothing has
    // been sent to the wallet in this phase, so the panel must not
    // claim it is waiting on a signature yet.
    setPhase("preparing");
    let sendPromise: Promise<string> | null = null;
    try {
      // Fresh balance + gas plan at send time — never trust figures
      // read at quote time, and never hand the wallet a bare
      // transaction it has to fee-estimate on its own (the failure
      // that produced the vague "tx fee issue" over WalletConnect).
      // Both reads go direct to the Base RPC (never the wallet
      // relay — see rpcCall), and the whole prepare is raced
      // against PREPARE_TIMEOUT_MS: if the reads don't settle,
      // the phase ends in a clear error and a retry instead of
      // hanging on "Preparing the trade…" forever, and nothing is
      // dispatched to the wallet.
      const valueHex = `0x${BigInt(quote.callValueWei).toString(16)}`;
      const txBase = {
        from: account,
        to: quote.callTarget,
        data: quote.callData,
        value: valueHex,
      };
      const [bal, plan] = await Promise.race([
        Promise.all([ethBalance(account), planGas(txBase)]),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new PrepareTimeout()), PREPARE_TIMEOUT_MS);
        }),
      ]);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      if (bal === null || plan === null) {
        setPhase("quoted");
        setError(
          "Couldn't check your balance and the network fee just now — the Base network didn't answer. Nothing was sent to your wallet; tap Buy to try again.",
        );
        return;
      }
      setEthBalWei(bal);
      setGasPlan(plan);
      setGasPlanSettled(true);
      const need = BigInt(quote.callValueWei) + plan.costWei;
      if (bal < need) {
        setPhase("quoted");
        setError(
          `Not enough ETH on Base for this buy: it needs ≈ ${fmtEthWei(need)} ETH (trade + network fee) and your wallet holds ${fmtEthWei(bal)} ETH on Base. Add or bridge ETH to Base, then re-quote.`,
        );
        return;
      }
      balanceBefore.current = await balanceOf(address, account);
      const tx: Record<string, string> = { ...txBase };
      if (plan) {
        tx.gas = `0x${plan.gas.toString(16)}`;
        if (plan.maxFeePerGas !== undefined && plan.maxPriorityFeePerGas !== undefined) {
          tx.maxFeePerGas = `0x${plan.maxFeePerGas.toString(16)}`;
          tx.maxPriorityFeePerGas = `0x${plan.maxPriorityFeePerGas.toString(16)}`;
        } else if (plan.gasPrice !== undefined) {
          tx.gasPrice = `0x${plan.gasPrice.toString(16)}`;
        }
      }
      // Session check before anything is dispatched: a
      // WalletConnect session that doesn't cover Base, or a wallet
      // sitting on another chain, makes the request fail or vanish
      // on the wallet side — catch it here, in words.
      if (wallet.via === "walletconnect") {
        const problem = wallet.checkSession();
        if (problem) {
          setPhase("quoted");
          setError(problem);
          return;
        }
      }
      // Dispatch — the signature wait starts HERE, the moment the
      // request is actually handed to the wallet, not at the tap.
      setPhase("sending");
      sendPromise = provider.request({
        method: "eth_sendTransaction",
        params: [tx],
      }) as Promise<string>;
      // Diagnostics: record the dispatch and its settlement, so a
      // failed buy can be told apart — relay send died, wallet
      // rejected, or the answer simply never came back.
      let sendSettled = false;
      console.info("[pixelpad-buy] eth_sendTransaction dispatched", {
        via: wallet.via,
        pageVisible: document.visibilityState === "visible",
        pageFocused: document.hasFocus(),
      });
      void sendPromise.then(
        () => {
          sendSettled = true;
          console.info("[pixelpad-buy] relay send resolved");
        },
        (e) => {
          sendSettled = true;
          console.info("[pixelpad-buy] relay send rejected:", errText(e));
        },
      );
      // Bring the wallet forward — but NOT in the same instant as
      // the dispatch. A WalletConnect request is only a relay
      // message, and if the app switch backgrounds this webview
      // before the send has actually gone out, the request can die
      // in transit: the wallet opens with nothing to sign while
      // the panel waits (the owner's repeated report). So the
      // transaction goes first and the app-open follows ~1.75s
      // later, only if the request is still unanswered and the
      // page is still in front (a backgrounded page means the user
      // already switched apps by hand). This timed open is a bonus
      // path only — iOS drops programmatic navigations often
      // enough that the mechanism of record is the waiting panel's
      // large tap-to-open button, a genuine gesture on the app's
      // bare scheme. Two more layers run underneath both: the sign
      // client's own per-request deeplink (armed by the deeplink
      // choice wallet.tsx records at connect time) and the relay
      // itself. Injected wallets surface their own prompt and need
      // none of this.
      if (wallet.via === "walletconnect") {
        setTimeout(() => {
          if (
            !mounted.current ||
            sendAttempt.current !== attempt ||
            sendSettled ||
            document.visibilityState !== "visible"
          ) {
            return;
          }
          const opened = wallet.openWalletApp();
          console.info("[pixelpad-buy] delayed wallet bring-forward", {
            opened,
            format: "bare native scheme",
            delayMs: 1750,
          });
        }, 1750);
      }
      const hash = await Promise.race([
        sendPromise,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new SignTimeout()), SIGN_TIMEOUT_MS);
        }),
      ]);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      setTxHash(hash);
      setPhase("pending");
      void waitForReceipt(hash);
    } catch (e) {
      if (!mounted.current) return;
      setPhase("quoted");
      if (e instanceof SignTimeout) {
        console.info(
          "[pixelpad-buy] signature wait timed out after",
          SIGN_TIMEOUT_MS,
          "ms",
        );
        setSendTimedOut(true);
        // The wallet never answered. The request may still be
        // sitting inside the app — keep listening for it, so a
        // late approval still lands in the panel instead of being
        // silently dropped.
        if (sendPromise) {
          void sendPromise.then(
            (hash) => {
              if (!mounted.current || sendAttempt.current !== attempt) return;
              setError(null);
              setSendTimedOut(false);
              setTxHash(hash);
              setPhase("pending");
              void waitForReceipt(hash);
            },
            () => {
              // A late rejection after the timeout is moot — the
              // panel already told the user to check and retry.
            },
          );
        }
        setError(
          "Your wallet didn't answer within 90 seconds — nothing was signed. The request may still be waiting inside the app: open your wallet and check. If it's there, approve it there and this panel will pick it up; if nothing is there, tap Buy to send a fresh request.",
        );
        return;
      }
      setError(errText(e));
    }
  };

  return (
    <section className="panel p-6 sm:p-8" aria-label={`Buy ${symbol} through Pixelpad`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
          Buy <span className="font-mono text-base text-[var(--accent2)]">${symbol}</span>
        </h3>
        <span className="status-live">● LIVE</span>
      </div>
      <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
        Your wallet, your keys, your signature — Pixelpad never holds
        funds. The trade routes through Zora's router with Pixelpad as
        trade referrer (0.04% of the trade, out of the protocol fee).
      </p>

      {!account && (
        <div className="mt-5">
          <p className="text-[15px] leading-relaxed">
            Connect a wallet to buy here — MetaMask, Coinbase Wallet,
            Rainbow, or any WalletConnect wallet. The panel lights
            up the moment you're connected on Base.
          </p>
          <button
            type="button"
            onClick={wallet.openConnect}
            className="btn-accent mt-4 w-full px-4 py-3.5 text-[15px]"
          >
            Connect wallet
          </button>
          <a
            href={zoraUrl}
            target="_blank"
            rel="noreferrer"
            className="btn-ghost mt-3 block px-4 py-2.5 text-center text-[13px]"
          >
            Or trade on Zora ↗
          </a>
        </div>
      )}

      {account && !onBase && (
        <div className="mt-5">
          <p className="font-mono text-xs text-[var(--dim)]">
            WALLET {shortAddr(account)} · WRONG NETWORK
          </p>
          <button
            type="button"
            onClick={() => void wallet.switchToBase()}
            className="btn-accent mt-4 w-full px-4 py-3.5 text-[15px]"
          >
            Switch to Base
          </button>
          {wallet.connectError && (
            <p role="alert" className="mt-3 text-sm font-medium text-[var(--red)]">
              {wallet.connectError}
            </p>
          )}
        </div>
      )}

      {account && onBase && (
        <div className="mt-5">
          <p className="font-mono text-xs text-[var(--dim)]">
            WALLET {shortAddr(account)} · BASE · PAYING WITH ETH
          </p>
          <p className="mt-1.5 font-mono text-xs text-[var(--dim)]">
            ETH ON BASE:{" "}
            <span className="text-[var(--text)]">
              {ethBalWei !== null ? `${fmtEthWei(ethBalWei)} ETH` : "…"}
            </span>
          </p>

          <label
            htmlFor="buy-usd"
            className="mb-1 mt-4 block text-sm font-medium"
          >
            Amount (USD)
          </label>
          <div className="flex gap-2">
            <input
              id="buy-usd"
              className="px-input min-w-0 flex-1"
              inputMode="decimal"
              type="text"
              min={0.1}
              max={1000}
              step="0.01"
              value={usd}
              disabled={busy}
              onChange={(e) => {
                setUsd(e.target.value);
                setQuote(null);
                if (phase === "quoted") setPhase("idle");
              }}
            />
            <button
              type="button"
              onClick={requestQuote}
              disabled={busy || quoteMutation.isPending}
              className="btn-ghost shrink-0 px-4 py-2 text-[13px] disabled:opacity-60"
            >
              {quoteMutation.isPending ? "Quoting…" : "Get quote"}
            </button>
          </div>
          <div className="mt-2.5 flex flex-wrap gap-2" role="group" aria-label="Quick amounts">
            {QUICK_AMOUNTS.map((a) => (
              <button
                key={a}
                type="button"
                disabled={busy}
                aria-pressed={usd === a}
                onClick={() => {
                  setUsd(a);
                  setQuote(null);
                  if (phase === "quoted") setPhase("idle");
                }}
                className="px-chip px-3.5 py-1.5 font-mono text-xs"
                style={
                  usd === a
                    ? { borderColor: "var(--accent)", color: "var(--text)" }
                    : { color: "var(--dim)" }
                }
              >
                ${a}
              </button>
            ))}
          </div>

          {quote && phase !== "done" && (
            <div
              className="mt-5 space-y-2 p-4 font-mono text-xs leading-relaxed sm:p-5"
              style={{
                border: "1px solid var(--border)",
                borderRadius: 10,
                background: "var(--ink)",
              }}
            >
              <div className="flex justify-between gap-3">
                <span className="text-[var(--dim)]">YOU PAY</span>
                <span>
                  {fmtEth(quote.ethAmount)} ETH · {fmtUsd(quote.usdAmount)}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--dim)]">ETH PRICE</span>
                <span>{fmtUsd(quote.ethUsd)}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--dim)]">NETWORK FEE ≈</span>
                <span>
                  {gasPlan
                    ? `${fmtEthWei(gasPlan.costWei)} ETH`
                    : gasPlanSettled
                      ? "—"
                      : "estimating…"}
                </span>
              </div>
              {needWei !== null && (
                <div className="flex justify-between gap-3">
                  <span className="text-[var(--dim)]">TOTAL NEEDED</span>
                  <span>{fmtEthWei(needWei)} ETH</span>
                </div>
              )}
              <div className="flex justify-between gap-3">
                <span className="text-[var(--dim)]">YOU RECEIVE ≈</span>
                <span className="text-[var(--green)]">
                  {fmtTokens(quote.expectedOut)} ${symbol}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--dim)]">
                  MINIMUM ({(quote.slippage * 100).toFixed(0)}% SLIPPAGE)
                </span>
                <span>
                  {fmtTokens(quote.minOut)} ${symbol}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--dim)]">TRADE REFERRER</span>
                <span>PIXELPAD · 0.04%</span>
              </div>
            </div>
          )}

          {phase === "quoted" && quote && insufficient && ethBalWei !== null && needWei !== null && (
            <p role="alert" className="mt-5 text-sm font-medium leading-relaxed text-[var(--yellow)]">
              Not enough ETH on Base for this buy: it needs ≈{" "}
              {fmtEthWei(needWei)} ETH (trade + network fee) and your
              wallet holds {fmtEthWei(ethBalWei)} ETH on Base. Add or
              bridge ETH to Base, then re-quote.
            </p>
          )}
          {phase === "quoted" && quote && (
            <button
              type="button"
              onClick={() => void buy()}
              disabled={insufficient}
              className="btn-accent mt-5 w-full px-4 py-4 text-[15px] disabled:opacity-60"
            >
              {insufficient
                ? "Not enough Base ETH"
                : `Buy ${fmtUsd(quote.usdAmount)} of $${symbol}`}
            </button>
          )}
          {phase === "preparing" && (
            <p className="mt-5 font-mono text-xs text-[var(--dim)]">
              Preparing the trade — checking your balance and the
              network fee…
            </p>
          )}
          {phase === "sending" && (
            <div className="mt-5">
              <p className="font-mono text-xs text-[var(--dim)]">
                Waiting for your signature in {walletAppName}…
              </p>
              {wallet.via === "walletconnect" && (
                <>
                  <p className="mt-2 max-w-xl text-[13px] leading-relaxed text-[var(--dim)]">
                    The request was sent to {walletAppName} over
                    WalletConnect. Tap the button to open the app —
                    the approval is waiting inside it. (The tap has
                    to come from you: iOS only honors the jump out
                    of this browser when a real tap fires it.)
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
          {phase === "pending" && (
            <p className="mt-5 font-mono text-xs text-[var(--dim)]">
              Sent — waiting for confirmation on Base…
            </p>
          )}

          {phase === "done" && (
            <div
              className="mt-5 p-4 sm:p-5"
              style={{
                border: "1px solid var(--green)",
                borderRadius: 10,
                background: "var(--ink)",
              }}
              aria-live="polite"
            >
              <p className="font-[family-name:var(--font-serif)] text-xl font-medium text-[var(--green)]">
                Bought ✓
              </p>
              <p className="mt-2 text-[15px] leading-relaxed">
                {received !== null ? (
                  <>
                    {receivedExact ? "Received " : "Received ≈ "}
                    <strong>
                      {fmtTokens(received)} ${symbol}
                    </strong>{" "}
                    in {shortAddr(account)}.
                  </>
                ) : (
                  "The buy confirmed on Base."
                )}
              </p>
              <button
                type="button"
                className="btn-ghost mt-4 px-4 py-2 text-xs"
                onClick={() => {
                  setPhase("idle");
                  setQuote(null);
                  setTxHash(null);
                  setReceived(null);
                }}
              >
                Buy more
              </button>
            </div>
          )}

          {txHash && (
            <p className="mt-3 break-all font-mono text-[11px] text-[var(--dim)]">
              TX{" "}
              <a
                className="text-[var(--accent2)] underline"
                href={`https://basescan.org/tx/${txHash}`}
                target="_blank"
                rel="noreferrer"
              >
                {txHash}
              </a>
            </p>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="mt-3 text-sm font-medium text-[var(--red)]">
          {error}
        </p>
      )}
      {sendTimedOut && wallet.via === "walletconnect" && (
        <div className="mt-3">
          <p className="text-[13px] leading-relaxed text-[var(--dim)]">
            If this keeps happening, the session itself may be
            wedged — reconnecting clears it on both sides and pairs
            fresh.
          </p>
          <button
            type="button"
            onClick={() => void wallet.reconnect()}
            className="btn-ghost mt-2 px-4 py-2.5 text-[13px]"
          >
            Reconnect wallet
          </button>
        </div>
      )}
    </section>
  );
}
