"use client";

// Wallet connection for Pixelpad — one context the whole app shares
// (header button, connect modal, buy panel, launch form).
//
// Every angle in, because the page often runs where no wallet is
// injected (the Muse iOS in-app browser, plain mobile Safari):
//   1. Injected wallets, discovered the modern way (EIP-6963
//      announcements) with a legacy window.ethereum fallback —
//      MetaMask, Coinbase Wallet, Rainbow, Brave, Trust, any other.
//   2. WalletConnect v2 — via the owner's project ID (see
//      WALLETCONNECT_PROJECT_ID below) and the pinned
//      @walletconnect/ethereum-provider package, but with our own
//      hand-off UI: the provider runs with showQrModal off and we
//      render its pairing URI ourselves (QR code + per-wallet app
//      hand-off). Three hand-off mechanisms were tried and two
//      failed on the owner's phone (reports, 2026-12-09):
//        · The package's bundled AppKit modal fires the wallet's
//          native scheme through window.open(…, "_top") — a
//          top-frame navigation out of a sandboxed iframe.
//        · The native scheme (metamask://wc?uri=…) assigned to
//          window.location from the tap handler. The app opens,
//          but the user lands in MetaMask's in-app browser on
//          "A server with the specified hostname could not be
//          found". MetaMask's own deeplink source
//          (metamask-mobile, DeeplinkManager/handlers/legacy/
//          handleUniversalLink.ts, read 2026-12-09) shows why the
//          scheme form is the fragile one: the handler takes the
//          action from the URL's first PATH segment and requires
//          the hostname to be link.metamask.io or
//          metamask.app.link — in metamask://wc?uri=… the "wc"
//          sits in the HOST position with an empty path, so the
//          link depends entirely on an upstream scheme→universal
//          conversion producing the right shape.
//        · A plain anchor tap on the wallet's universal link,
//          https://link.metamask.io/wc?uri=…, is the form that
//          handler provably routes right: hostname is a supported
//          domain, action "wc" is whitelisted (no interstitial),
//          and the WC case re-parses the uri param straight into
//          the WalletConnect approval (connectWithWC). MetaMask's
//          rows therefore lead with a genuine anchor to that link;
//          the native scheme and the legacy metamask.app.link
//          universal link stay one tap away as second tries, next
//          to the QR code and copy-link fallbacks. Rainbow and
//          Bitget keep scheme-first rows (no failure reports;
//          Bitget has connected through this relay before).
//      There is deliberately NO "open this page in the wallet
//      app's browser" section: those dapp links embed this page's
//      own address, which inside the shell is an internal gateway
//      URL the wallet's browser cannot resolve — MetaMask's dapp
//      action loads it in its browser and dies on the same
//      dead-hostname page. The WalletConnect relay is the way in:
//      approval in the app settles the pending enable() over the
//      websocket, so switching back lands on Pixelpad connected
//      (iOS 17+ never auto-returns from a wallet app — the panel
//      says so).
//
// Signing requests (the buy flow) have their own hand-off problem,
// fixed 2026-12-09 after the owner reported a $0.33 PAD buy whose
// signature prompt never appeared in MetaMask — nothing pending, no
// notification: over WalletConnect a transaction request is only a
// relay message; unlike connection pairing it carries no URI to
// deep-link, and a backgrounded wallet app does not reliably
// surface it. So at dispatch time the buy panel (a) only starts the
// "waiting for signature" state once eth_sendTransaction is really
// on the wire, (b) brings the wallet app forward — the session's
// own app, matched from the WalletConnect session peer metadata,
// via WALLET_APP_LINKS below — so the pending request is in front
// of the user, and (c) gives up after a timeout with a clear retry
// instead of waiting forever. See Buy.tsx.
//
// The bring-forward got a second, deeper fix on 2026-12-10, from
// reading the installed @walletconnect/ethereum-provider bundle
// (the mechanism AppKit-based dapps get without thinking about
// it): on every session request the sign client looks up a
// WALLETCONNECT_DEEPLINK_CHOICE entry in storage and, when one is
// present, fires <href>/wc?requestId=…&sessionTopic=… at the
// wallet — the request itself, attached to the existing session,
// not a new pairing. AppKit's modal writes that entry when the
// user picks a wallet; this app's custom hand-off panel never
// did, so every signature request went out with NO SDK
// bring-forward at all. The panel now records the choice on the
// wallet-row tap, adopt() re-records it from the session peer
// name (QR pairings and restores included), and disconnect
// clears it. See setWcDeepLinkChoice below.
//
// Connect itself got a fourth fix on 2026-12-10: tapping CONNECT
// died instantly with WalletConnect's "No internet connection
// detected" error on a phone with working internet — the relayer
// gates its transport on navigator.onLine, which misfires false
// in this webview. See correctFalseOfflineFlag below: the flag is
// only believed after a real request fails too.
//
// Non-custodial throughout: connecting only reveals the address and
// lets the site ask the wallet to sign. Pixelpad never sees a key.

import {
createContext,
useCallback,
useContext,
useEffect,
useRef,
useState,
type ReactNode,
} from "react";
import type WalletConnectProvider from "@walletconnect/ethereum-provider";
import QRCode from "react-qr-code";
// Logo served from Zora's CDN (same rocket as the PAD coin image) until
// public/pixelpad-profile.webp can be uploaded to the repo (binary files
// can't go through the snapshot push route).
const pixelpadProfile =
  "https://scontent-iad4-1.choicecdn.com/-/rs:fit:600:600/f:best/aHR0cHM6Ly9tYWdpYy5kZWNlbnRyYWxpemVkLWNvbnRlbnQuY29tL2lwZnMvYmFmeWJlaWFub3h0MjJiMmh1NGx1bWE3c25sYW1rdmpuc282ZWltZmtlamUyeHZ4ZzVlcG80MjdoZWk=";
import { shortAddr } from "./ui";

export const BASE_CHAIN_ID = 8453;
export const BASE_CHAIN_ID_HEX = "0x2105"; // 8453

// WalletConnect project ID — read from the environment, never
// hard-coded: NEXT_PUBLIC_REOWN_PROJECT_ID, the pad owner's project
// at Reown (formerly WalletConnect Cloud, https://cloud.reown.com).
// Set it in .env.local for local dev and in the Vercel project's
// Environment Variables for deploys (see .env.example and the
// README). A project ID is a public identifier for the site, not a
// secret key. The provider package is pinned in package.json
// (@walletconnect/ethereum-provider) and bundled at build time —
// never loaded at runtime from an unpinned specifier (see
// initWalletConnect). If the variable is unset, the connect modal
// falls back to labeling WalletConnect "setup needed" and injected
// wallets keep working.
export const WALLETCONNECT_PROJECT_ID =
  process.env.NEXT_PUBLIC_REOWN_PROJECT_ID ?? "";

export interface EthProvider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
  removeListener?(event: string, handler: (...args: unknown[]) => void): void;
  isMetaMask?: boolean;
  isCoinbaseWallet?: boolean;
  isRainbow?: boolean;
  providers?: EthProvider[];
}

interface WcProvider extends EthProvider {
  enable(): Promise<unknown>;
  disconnect(): Promise<void>;
  accounts?: string[];
  chainId?: number;
  // The WalletConnect session, when one is live: its peer metadata
  // names the wallet app on the other end ("MetaMask", "Rainbow",
  // …), which is how the buy flow knows which app to bring forward
  // when a signature request is dispatched. Its namespaces say
  // which chains the session actually covers — the buy flow checks
  // Base is among them before sending anything.
  session?: {
    peer?: { metadata?: { name?: string } };
    namespaces?: {
      eip155?: { chains?: string[]; accounts?: string[] };
    };
  };
  signer?: {
    session?: {
      peer?: { metadata?: { name?: string } };
      namespaces?: {
        eip155?: { chains?: string[]; accounts?: string[] };
      };
    };
  };
}

export interface DiscoveredWallet {
  uuid: string;
  name: string;
  rdns: string;
  icon: string | null;
  provider: EthProvider;
}

export type WalletVia = "injected" | "walletconnect";

interface WalletContextValue {
  account: string | null;
  chainId: string | null;
  provider: EthProvider | null;
  via: WalletVia | null;
  walletName: string | null;
  onBase: boolean;
  connecting: boolean;
  connectError: string | null;
  discovered: DiscoveredWallet[];
  wcUri: string | null;
  wcPending: boolean;
  // Name of the wallet app on the other end of a WalletConnect
  // session (from its peer metadata), e.g. "MetaMask" — null for
  // injected connections and before a session exists.
  peerWalletName: string | null;
  // Bring the connected WalletConnect session's wallet app to the
  // foreground (its plain app-open link, no pairing URI). Used when
  // a signature request is dispatched: the request waits inside the
  // app, so the app has to come forward for the user to see it.
  // Returns false when no app could be matched.
  openWalletApp: () => boolean;
  // Pre-send session check: for a WalletConnect connection, verify
  // the live session covers Base (eip155:8453) and the wallet
  // reports chain 8453; for an injected connection, that the wallet
  // is on Base. Returns a user-facing problem string, or null when
  // the session is clear to sign.
  checkSession: () => string | null;
  connectInjected: (w: DiscoveredWallet) => Promise<void>;
  connectWalletConnect: () => Promise<void>;
  cancelWalletConnect: () => void;
  disconnect: () => Promise<void>;
  // Escape hatch for a wedged session: tear the connection down on
  // both sides (the WalletConnect session is terminated, not just
  // forgotten locally) and reopen the connect panel to re-pair.
  reconnect: () => Promise<void>;
  switchToBase: () => Promise<void>;
  openConnect: () => void;
}

const WalletContext = createContext<WalletContextValue | null>(null);

export function useWallet(): WalletContextValue {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error("useWallet must be used inside WalletProvider");
  return ctx;
}

export function errText(e: unknown): string {
  if (e && typeof e === "object") {
    const code = (e as { code?: number }).code;
    if (code === 4001) return "You rejected the request in your wallet.";
    // Wallets (WalletConnect relays especially) often bury the real
    // reason one level down, in data.message or a nested cause —
    // surface the most specific message available, and don't cut it
    // off so short that the actual cause disappears.
    const candidates: unknown[] = [
      (e as { data?: { message?: unknown } }).data?.message,
      (e as { cause?: { message?: unknown } }).cause?.message,
      (e as { message?: string }).message,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.length > 0) {
        return c.length > 400 ? `${c.slice(0, 400)}…` : c;
      }
    }
  }
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------------------
// Discovery: EIP-6963 announcements + legacy window.ethereum fallback
// ---------------------------------------------------------------------------

interface Eip6963Detail {
  info: { uuid: string; name: string; icon?: string; rdns: string };
  provider: EthProvider;
}

function legacyWallets(): DiscoveredWallet[] {
  if (typeof window === "undefined") return [];
  const w = window as unknown as { ethereum?: EthProvider };
  const eth = w.ethereum;
  if (!eth) return [];
  const list = Array.isArray(eth.providers) && eth.providers.length > 0
    ? eth.providers
    : [eth];
  return list.map((p, i) => ({
    uuid: `legacy-${i}`,
    name: p.isMetaMask
      ? "MetaMask"
      : p.isCoinbaseWallet
        ? "Coinbase Wallet"
        : p.isRainbow
          ? "Rainbow"
          : "Browser wallet",
    rdns: p.isMetaMask
      ? "io.metamask"
      : p.isCoinbaseWallet
        ? "com.coinbase.wallet"
        : p.isRainbow
          ? "me.rainbow"
          : "",
    icon: null,
    provider: p,
  }));
}

function useDiscoveredWallets(): DiscoveredWallet[] {
  const [wallets, setWallets] = useState<DiscoveredWallet[]>([]);
  useEffect(() => {
    const found = new Map<string, DiscoveredWallet>();
    const publish = () => {
      const announced = [...found.values()];
      // If nothing announced itself, fall back to window.ethereum so
      // older wallets still show up.
      setWallets(announced.length > 0 ? announced : legacyWallets());
    };
    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent<Eip6963Detail>).detail;
      if (!detail?.provider || !detail.info?.uuid) return;
      found.set(detail.info.uuid, {
        uuid: detail.info.uuid,
        name: detail.info.name || "Wallet",
        rdns: detail.info.rdns || "",
        icon: detail.info.icon ?? null,
        provider: detail.provider,
      });
      publish();
    };
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    publish();
    // Some wallets announce a beat late; ask once more shortly after.
    const t = setTimeout(() => {
      window.dispatchEvent(new Event("eip6963:requestProvider"));
      publish();
    }, 600);
    return () => {
      window.removeEventListener("eip6963:announceProvider", onAnnounce);
      clearTimeout(t);
    };
  }, []);
  return wallets;
}

// ---------------------------------------------------------------------------
// (Removed) "Open this page in the wallet app's browser" deep links.
// They embedded this page's own address (window.location.href) in
// <wallet-domain>/dapp/<host><path> links — but inside the shell
// that address is an internal gateway URL, not a public one, so the
// wallet's browser could never resolve its hostname and died on
// "A server with the specified hostname could not be found"
// (MetaMask's dapp action → handleBrowserUrl, per its deeplink
// source). WalletConnect below is the only same-device way in.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// WalletConnect hand-off links: turn the pairing URI into a tap that
// opens one specific wallet app on the SAME device and lands on its
// WalletConnect approval screen. Every link is in the
// <base>wc?uri=<encoded pairing URI> shape; wallets differ in which
// mechanism leads:
//
//   primary: "universal" (MetaMask) — the row is a genuine anchor
//     to the wallet's universal link. Per MetaMask's deeplink
//     handler source (read 2026-12-09), that is the form it routes
//     deterministically: supported hostname, action from the first
//     path segment, "wc" whitelisted, uri param re-parsed into the
//     approval flow. The native scheme failed twice on the owner's
//     phone (app opens, then its browser dies on a dead hostname),
//     so it is demoted to a second try here, alongside MetaMask's
//     legacy Branch universal domain (metamask.app.link — the
//     other hostname its handler accepts).
//   primary: "scheme" (Rainbow, Bitget) — the row is a button that
//     assigns the wallet's native app scheme (WalletConnect
//     explorer registry, checked live 2026-12-09: Rainbow
//     rainbow://, Bitget bitkeep://) to window.location from
//     inside the tap handler; the webview can't load a foreign
//     scheme, so it delegates to the OS and the app opens in
//     place. Their universal links are the second try.
//   Whichever mechanism leads, if the page is still visible a few
//   seconds after the tap the app plainly didn't take over, and
//   the panel reveals the other mechanisms as second tries, next
//   to the QR code and copy-link fallbacks.
// ---------------------------------------------------------------------------

export const WC_WALLET_LINKS: Array<{
  name: string;
  rdns: string;
  primary: "universal" | "scheme";
  // The wallet app's bare native scheme ("metamask://") — recorded
  // as the WalletConnect deeplink choice when the user picks this
  // wallet, so the sign client can build its session-request link
  // (<scheme>/wc?requestId=…&sessionTopic=…) on it later.
  schemeBase: string;
  schemeHref: (wcUri: string) => string;
  universalHref: (wcUri: string) => string;
  legacyUniversalHref?: (wcUri: string) => string;
}> = [
  {
    name: "MetaMask",
    rdns: "io.metamask",
    primary: "universal",
    schemeBase: "metamask://",
    schemeHref: (wcUri) =>
      `metamask://wc?uri=${encodeURIComponent(wcUri)}`,
    universalHref: (wcUri) =>
      `https://link.metamask.io/wc?uri=${encodeURIComponent(wcUri)}`,
    legacyUniversalHref: (wcUri) =>
      `https://metamask.app.link/wc?uri=${encodeURIComponent(wcUri)}`,
  },
  {
    name: "Rainbow",
    rdns: "me.rainbow",
    primary: "scheme",
    schemeBase: "rainbow://",
    schemeHref: (wcUri) =>
      `rainbow://wc?uri=${encodeURIComponent(wcUri)}`,
    universalHref: (wcUri) =>
      `https://rnbwapp.com/wc?uri=${encodeURIComponent(wcUri)}`,
  },
  {
    name: "Bitget Wallet",
    rdns: "com.bitget.web3",
    primary: "scheme",
    schemeBase: "bitkeep://",
    schemeHref: (wcUri) =>
      `bitkeep://wc?uri=${encodeURIComponent(wcUri)}`,
    universalHref: (wcUri) =>
      `https://bkapp.vip/wc?uri=${encodeURIComponent(wcUri)}`,
  },
];

// Fire an app hand-off from inside a tap handler. Assigning a
// foreign scheme to window.location is the one navigation a webview
// cannot perform itself, so it hands the URL to the OS — which is
// exactly the app-opening path. Never call this from an async
// callback (a pairing event, a timer): outside a user gesture, iOS
// and Android silently drop scheme navigations.
export function openInWalletApp(href: string) {
  window.location.href = href;
}

// ---------------------------------------------------------------------------
// Wallet-app open links: bring an already-connected wallet app to
// the foreground so a dispatched signature request is in front of
// the user. Unlike the pairing hand-off above there is no wc: URI
// to carry — the WalletConnect session is already established and
// the request travels over the relay — so these are the apps'
// plain open links: the native scheme (fired from a tap via
// openInWalletApp) and the universal-link root (a genuine anchor).
// Which app is on the other end comes from the session's peer
// metadata name, matched case-insensitively by substring.
// ---------------------------------------------------------------------------

export interface WalletAppLink {
  name: string;
  // Lowercase substrings matched against the WalletConnect session
  // peer name ("MetaMask", "Rainbow", "Bitget Wallet", …).
  match: string[];
  schemeHref: string;
  universalHref: string;
}

export const WALLET_APP_LINKS: WalletAppLink[] = [
  {
    name: "MetaMask",
    match: ["metamask"],
    schemeHref: "metamask://",
    universalHref: "https://link.metamask.io/",
  },
  {
    name: "Rainbow",
    match: ["rainbow"],
    schemeHref: "rainbow://",
    universalHref: "https://rnbwapp.com/",
  },
  {
    name: "Bitget Wallet",
    match: ["bitget", "bitkeep"],
    schemeHref: "bitkeep://",
    universalHref: "https://bkapp.vip/",
  },
];

export function matchWalletApp(
  peerName: string | null,
): WalletAppLink | null {
  if (!peerName) return null;
  const n = peerName.toLowerCase();
  return (
    WALLET_APP_LINKS.find((l) => l.match.some((m) => n.includes(m))) ??
    null
  );
}

// The wallet app's name from a WalletConnect provider's live
// session peer metadata — best-effort; the provider's session can
// sit on the provider itself or on its signer connection.
function wcPeerName(p: EthProvider): string | null {
  const wc = p as WcProvider;
  const name =
    wc.session?.peer?.metadata?.name ??
    wc.signer?.session?.peer?.metadata?.name;
  return typeof name === "string" && name.length > 0 ? name : null;
}

// ---------------------------------------------------------------------------
// The WalletConnect deeplink choice — the storage entry the sign
// client reads on EVERY session request (verified in the installed
// @walletconnect/ethereum-provider 2.23.9 bundle: the request path
// loads "WALLETCONNECT_DEEPLINK_CHOICE" from storage and, when it
// holds { href }, fires <href>/wc?requestId=…&sessionTopic=… via
// window.open — target "_top" inside an iframe like this one).
// That link carries the pending request's id on the EXISTING
// session; it is not a pairing link and starts no new session.
// AppKit's modal writes the entry when the user picks a wallet
// (its setWalletConnectDeepLink); with showQrModal off, nothing
// wrote it, so requests left with no SDK bring-forward at all.
// Recorded here on the hand-off panel's wallet tap and again at
// adopt() time from the session peer name; cleared on disconnect.
// ---------------------------------------------------------------------------

const WC_DEEPLINK_CHOICE_KEY = "WALLETCONNECT_DEEPLINK_CHOICE";

export function setWcDeepLinkChoice(name: string, href: string) {
  try {
    localStorage.setItem(
      WC_DEEPLINK_CHOICE_KEY,
      JSON.stringify({ href, name }),
    );
  } catch {
    // Storage unavailable in this webview — the SDK then skips its
    // deeplink, and the buy panel's own tap-to-open button remains
    // the bring-forward path.
  }
}

export function clearWcDeepLinkChoice() {
  try {
    localStorage.removeItem(WC_DEEPLINK_CHOICE_KEY);
  } catch {
    // Best-effort.
  }
}

// ---------------------------------------------------------------------------
// The false-offline flag (connect failure, diagnosed 2026-12-10 from
// the owner's report "white wallet connect button no worka" and a
// probe capture of the live build): tapping WalletConnect's CONNECT
// died instantly with "No internet connection detected. Please
// restart your network and try again." — on a phone with working
// internet. The string lives in @walletconnect/core's relayer:
// before opening the relay transport (and before every publish) it
// runs confirmOnlineStateOrThrow(), which in a browser is exactly
// `navigator.onLine` (@walletconnect/utils isOnline → Wt()). That
// flag is a guess about LAN reachability, not connectivity — MDN
// documents it as unreliable in both directions, and it reads
// false inside some in-app webviews while every request succeeds
// (the same error blocking users is RainbowKit issue #1812). The
// Muse app's webview is one of the environments that trips it:
// the relayer refuses to start, no pairing URI is ever created,
// and the hand-off panel never appears.
//
// The correction: when the flag says offline, don't believe it
// until a real request fails too. Probe the Base RPC endpoint
// (the same public endpoint the buy flow already reads through).
// Any HTTP answer proves the network works, so redefine the
// instance's onLine getter to true for the rest of the page
// session — the relayer reads the property live on every check,
// so its gate passes and its network-change handling stops
// treating the session as disrupted. If the probe itself fails
// at the network level, the device really is offline: leave the
// flag alone and let the connect flow say so in plain words
// instead of surfacing the SDK's misleading message.
// ---------------------------------------------------------------------------

const BASE_RPC_URL = "https://mainnet.base.org";
let onlineProbe: Promise<boolean> | null = null;

export function correctFalseOfflineFlag(): Promise<boolean> {
  if (typeof navigator === "undefined" || navigator.onLine) {
    return Promise.resolve(true);
  }
  if (!onlineProbe) {
    onlineProbe = (async () => {
      try {
        const ctl = new AbortController();
        const timer = window.setTimeout(() => ctl.abort(), 6000);
        try {
          await fetch(BASE_RPC_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "eth_chainId",
              params: [],
            }),
            signal: ctl.signal,
          });
        } finally {
          window.clearTimeout(timer);
        }
        // Any HTTP response at all — even an error status — proves
        // the network path works; only a network-level failure
        // rejects. The flag was lying: correct it for this page.
        try {
          Object.defineProperty(window.navigator, "onLine", {
            configurable: true,
            get: () => true,
          });
          console.info(
            "[pixelpad wallet] navigator.onLine reported offline but a Base RPC probe succeeded — correcting the flag so WalletConnect will start",
          );
        } catch {
          // The property couldn't be redefined in this webview;
          // the connect flow translates the SDK's error if it
          // still fires.
        }
        return true;
      } catch {
        // Conditions may change — don't cache a failure.
        onlineProbe = null;
        return false;
      }
    })();
  }
  return onlineProbe;
}

// ---------------------------------------------------------------------------
// Provider: connection state, restore, events, Base enforcement
// ---------------------------------------------------------------------------

const LS_KEY = "pixelpad.wallet.v1";

interface SavedConnection {
  via: WalletVia;
  rdns?: string;
  name?: string;
}

function loadSaved(): SavedConnection | null {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedConnection;
    return parsed && (parsed.via === "injected" || parsed.via === "walletconnect")
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function saveConnection(c: SavedConnection | null) {
  try {
    if (c) localStorage.setItem(LS_KEY, JSON.stringify(c));
    else localStorage.removeItem(LS_KEY);
  } catch {
    // Storage can be unavailable in some webviews; connection then
    // simply doesn't persist across reloads.
  }
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const discovered = useDiscoveredWallets();
  const [provider, setProvider] = useState<EthProvider | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [chainId, setChainId] = useState<string | null>(null);
  const [via, setVia] = useState<WalletVia | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [wcUri, setWcUri] = useState<string | null>(null);
  const [wcPending, setWcPending] = useState(false);
  const [peerWalletName, setPeerWalletName] = useState<string | null>(null);
  const wcRef = useRef<WcProvider | null>(null);
  const wcAttempt = useRef(0);
  const restoreTried = useRef(false);

  const onBase = chainId === BASE_CHAIN_ID_HEX;

  const clearSession = useCallback(() => {
    setProvider(null);
    setAccount(null);
    setChainId(null);
    setVia(null);
    setWalletName(null);
    setPeerWalletName(null);
    saveConnection(null);
    clearWcDeepLinkChoice();
  }, []);

  // Wire a freshly connected provider into state + persistence.
  const adopt = useCallback(
    (
      p: EthProvider,
      acct: string,
      cid: string | null,
      how: WalletVia,
      name: string,
      rdns?: string,
    ) => {
      setProvider(p);
      setAccount(acct);
      setChainId(cid);
      setVia(how);
      setWalletName(name);
      // For a WalletConnect session, remember which app is on the
      // other end so a later signature request can bring it forward.
      const peer = how === "walletconnect" ? wcPeerName(p) : null;
      setPeerWalletName(peer);
      // …and record that app as the deeplink choice, so the sign
      // client's own per-request deeplink fires for this session
      // too (covers pairings made by QR scan, where no hand-off
      // row was ever tapped, and sessions restored on a later
      // visit). See setWcDeepLinkChoice.
      if (how === "walletconnect") {
        const app = matchWalletApp(peer);
        if (app) setWcDeepLinkChoice(app.name, app.schemeHref);
      }
      saveConnection({ via: how, rdns, name });
    },
    [],
  );

  // Keep account / chain in sync with the active wallet's own events.
  useEffect(() => {
    if (!provider) return;
    const onAccounts = (...args: unknown[]) => {
      const accs = args[0] as string[] | undefined;
      if (Array.isArray(accs) && accs[0]) {
        setAccount(accs[0]);
      } else {
        clearSession();
      }
    };
    const onChain = (...args: unknown[]) => {
      if (typeof args[0] === "string") setChainId(args[0]);
      else if (typeof args[0] === "number")
        setChainId(`0x${args[0].toString(16)}`);
    };
    const onDisconnect = () => clearSession();
    provider.on?.("accountsChanged", onAccounts);
    provider.on?.("chainChanged", onChain);
    provider.on?.("disconnect", onDisconnect);
    return () => {
      provider.removeListener?.("accountsChanged", onAccounts);
      provider.removeListener?.("chainChanged", onChain);
      provider.removeListener?.("disconnect", onDisconnect);
    };
  }, [provider, clearSession]);

  const connectInjected = useCallback(
    async (w: DiscoveredWallet) => {
      setConnectError(null);
      setConnecting(true);
      try {
        const accs = (await w.provider.request({
          method: "eth_requestAccounts",
        })) as string[];
        if (!Array.isArray(accs) || !accs[0]) {
          throw new Error("The wallet didn't return an account.");
        }
        const cid = (await w.provider.request({
          method: "eth_chainId",
        })) as string;
        adopt(
          w.provider,
          accs[0],
          typeof cid === "string" ? cid : null,
          "injected",
          w.name,
          w.rdns,
        );
        setModalOpen(false);
      } catch (e) {
        setConnectError(errText(e));
      } finally {
        setConnecting(false);
      }
    },
    [adopt],
  );

  const initWalletConnect = useCallback(async (): Promise<WcProvider> => {
    if (wcRef.current) return wcRef.current;
    if (!WALLETCONNECT_PROJECT_ID) {
      throw new Error(
        "WalletConnect needs a project ID first — see the note in the connect panel.",
      );
    }
    // Correct a lying offline flag before the provider initializes:
    // its relayer checks navigator.onLine before opening the relay
    // transport, and in-app webviews can report offline while every
    // request succeeds (see correctFalseOfflineFlag above). Runs on
    // the restore path too, so a restored session's transport can
    // open on a later visit.
    await correctFalseOfflineFlag();
    // @walletconnect/ethereum-provider is pinned in package.json and
    // bundled at build time; the dynamic import only defers loading
    // its (large) bundle until a visitor actually picks
    // WalletConnect. It is never fetched at runtime from an unpinned
    // specifier — unreviewed code must never execute in visitors'
    // browsers.
    const { EthereumProvider } = await import(
      "@walletconnect/ethereum-provider"
    );
    const wc: WalletConnectProvider = await EthereumProvider.init({
      projectId: WALLETCONNECT_PROJECT_ID,
      // Base is the one required chain — Pixelpad trades nowhere
      // else, so the wallet session is scoped to it from the start.
      chains: [BASE_CHAIN_ID],
      // NOT the package's QR modal — see the header note. With
      // showQrModal off, the provider emits its pairing URI as a
      // display_uri event (captured below) and our own panel renders
      // it: QR code + per-wallet hand-off rows.
      showQrModal: false,
      metadata: {
        name: "Pixelpad",
        description: "Pixelpad — a Zora coin launchpad on Base",
        url: window.location.origin,
        icons: [`${window.location.origin}${pixelpadProfile}`],
      },
      rpcMap: { [BASE_CHAIN_ID]: "https://mainnet.base.org" },
    });
    // The class's event/request surface is structurally the EIP-1193
    // provider this app already speaks; the cast bridges its
    // stricter generic listener types to the local WcProvider shape.
    wcRef.current = wc as unknown as WcProvider;
    // The provider re-emits the signer's pairing URI as display_uri
    // whenever a connection attempt starts; feed it to the hand-off
    // panel in the connect modal.
    wcRef.current.on?.("display_uri", (...args: unknown[]) => {
      if (typeof args[0] === "string") setWcUri(args[0]);
    });
    return wcRef.current;
  }, []);

  const connectWalletConnect = useCallback(async () => {
    // Attempt token: if the user cancels (or closes the modal) while
    // the wallet approval is still outstanding, the late settlement
    // of enable() must not adopt a session or resurrect errors.
    const attempt = ++wcAttempt.current;
    setConnectError(null);
    setConnecting(true);
    setWcUri(null);
    setWcPending(true);
    try {
      // If the browser claims it's offline AND a real request fails
      // too, stop here with an honest message instead of letting
      // WalletConnect surface its own ("restart your network") on a
      // phone whose only problem is a misfiring offline flag — or,
      // worse, when the device really is offline and the SDK text
      // is the only explanation the user gets.
      if (!(await correctFalseOfflineFlag())) {
        throw new Error(
          "No connection right now — this browser reports the device as offline, and a test request to the Base network failed too, so WalletConnect can't start. Check Wi-Fi or cellular, then tap Connect again.",
        );
      }
      const wc = await initWalletConnect();
      // enable() starts the pairing — the display_uri listener wired
      // in initWalletConnect feeds the hand-off panel — and resolves
      // once the wallet approves over the relay.
      await wc.enable();
      if (wcAttempt.current !== attempt) return; // cancelled meanwhile
      const accs = (wc.accounts ?? []) as string[];
      const acct = Array.isArray(accs) && accs[0] ? accs[0] : null;
      if (!acct) throw new Error("WalletConnect didn't return an account.");
      adopt(
        wc,
        acct,
        typeof wc.chainId === "number"
          ? `0x${wc.chainId.toString(16)}`
          : BASE_CHAIN_ID_HEX,
        "walletconnect",
        "WalletConnect",
      );
      setModalOpen(false);
    } catch (e) {
      if (wcAttempt.current === attempt) {
        const msg = errText(e);
        setConnectError(
          msg.includes("No internet connection detected")
            ? "WalletConnect stopped with its 'no internet connection' error even though this page is loading fine — this browser's offline flag is misfiring (a known WalletConnect snag in in-app browsers). Tap Connect to try again."
            : msg,
        );
      }
    } finally {
      if (wcAttempt.current === attempt) {
        setConnecting(false);
        setWcPending(false);
        setWcUri(null);
      }
    }
  }, [adopt, initWalletConnect]);

  const cancelWalletConnect = useCallback(() => {
    wcAttempt.current++;
    setConnecting(false);
    setWcPending(false);
    setWcUri(null);
    // Best-effort: tear down the pending pairing so a stray approval
    // later can't quietly establish a session the user walked away
    // from. Local state is already reset either way.
    void (async () => {
      try {
        await wcRef.current?.disconnect();
      } catch {
        // Nothing live to tear down.
      }
    })();
  }, []);

  const disconnect = useCallback(async () => {
    try {
      if (via === "walletconnect" && wcRef.current) {
        await wcRef.current.disconnect();
      }
    } catch {
      // Disconnect is best-effort; local state clears regardless.
    }
    clearSession();
    setModalOpen(false);
  }, [via, clearSession]);

  // Escape hatch for a wedged session: disconnect() terminates the
  // WalletConnect session on both sides of the relay (not just
  // local state), then the connect panel reopens for a fresh
  // pairing.
  const reconnect = useCallback(async () => {
    await disconnect();
    setConnectError(null);
    setModalOpen(true);
  }, [disconnect]);

  // Pre-send session check (see the context type): a session that
  // doesn't cover Base, or a wallet sitting on another chain, makes
  // eth_sendTransaction fail or vanish wallet-side — catch it here,
  // in words, before anything is dispatched.
  const checkSession = useCallback((): string | null => {
    if (via !== "walletconnect") {
      return onBase
        ? null
        : "Your wallet isn't on Base (chain 8453) — switch networks in your wallet, then tap Buy again.";
    }
    const wc = (wcRef.current ?? provider) as WcProvider | null;
    const session = wc?.session ?? wc?.signer?.session;
    if (session) {
      const ns = session.namespaces?.eip155;
      const chains = ns?.chains ?? [];
      const accounts = ns?.accounts ?? [];
      const coversBase =
        chains.includes(`eip155:${BASE_CHAIN_ID}`) ||
        accounts.some((a) => a.startsWith(`eip155:${BASE_CHAIN_ID}:`));
      if (!coversBase) {
        return "This WalletConnect session doesn't cover Base (chain 8453), so the buy can't be signed on it. Reconnect the wallet and approve with Base active — or open your wallet, switch it to Base, and tap Buy again.";
      }
    }
    const cid = typeof wc?.chainId === "number" ? wc.chainId : null;
    if (cid !== null && cid !== BASE_CHAIN_ID) {
      return `Your wallet is on chain ${cid}, not Base (8453) — open your wallet, switch to Base, then tap Buy again.`;
    }
    return null;
  }, [via, onBase, provider]);

  // Bring the WalletConnect session's wallet app forward with its
  // native scheme. Callers fire this from inside a tap handler (or
  // a handler chain the tap started) — outside a user gesture the
  // OS drops scheme navigations; the buy panel's waiting state
  // carries a genuine anchor to the app's universal link as the
  // gesture-safe second path.
  const openWalletApp = useCallback((): boolean => {
    const app = matchWalletApp(peerWalletName);
    if (!app) return false;
    openInWalletApp(app.schemeHref);
    return true;
  }, [peerWalletName]);

  const switchToBase = useCallback(async () => {
    if (!provider) return;
    setConnectError(null);
    try {
      await provider.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: BASE_CHAIN_ID_HEX }],
      });
      setChainId(BASE_CHAIN_ID_HEX);
    } catch (e) {
      const code = (e as { code?: number })?.code;
      if (code === 4902) {
        try {
          await provider.request({
            method: "wallet_addEthereumChain",
            params: [
              {
                chainId: BASE_CHAIN_ID_HEX,
                chainName: "Base",
                nativeCurrency: {
                  name: "Ether",
                  symbol: "ETH",
                  decimals: 18,
                },
                rpcUrls: ["https://mainnet.base.org"],
                blockExplorerUrls: ["https://basescan.org"],
              },
            ],
          });
          setChainId(BASE_CHAIN_ID_HEX);
          return;
        } catch (e2) {
          setConnectError(errText(e2));
          return;
        }
      }
      setConnectError(errText(e));
    }
  }, [provider]);

  // Silent restore: if a wallet was connected last visit, reconnect
  // without a prompt (eth_accounts / existing WalletConnect session).
  useEffect(() => {
    if (restoreTried.current || account) return;
    const saved = loadSaved();
    if (!saved) {
      restoreTried.current = true;
      return;
    }
    if (saved.via === "injected") {
      if (discovered.length === 0) return; // wait for announcements
      restoreTried.current = true;
      const target =
        discovered.find((w) => saved.rdns && w.rdns === saved.rdns) ??
        discovered[0];
      if (!target) return;
      void (async () => {
        try {
          const accs = (await target.provider.request({
            method: "eth_accounts",
          })) as string[];
          if (Array.isArray(accs) && accs[0]) {
            const cid = (await target.provider.request({
              method: "eth_chainId",
            })) as string;
            adopt(
              target.provider,
              accs[0],
              typeof cid === "string" ? cid : null,
              "injected",
              target.name,
              target.rdns,
            );
          } else {
            saveConnection(null);
          }
        } catch {
          // Silent restore is best-effort.
        }
      })();
    } else if (saved.via === "walletconnect" && WALLETCONNECT_PROJECT_ID) {
      restoreTried.current = true;
      void (async () => {
        try {
          const wc = await initWalletConnect();
          const accs = (wc.accounts ?? []) as string[];
          if (Array.isArray(accs) && accs[0]) {
            adopt(
              wc,
              accs[0],
              typeof wc.chainId === "number"
                ? `0x${wc.chainId.toString(16)}`
                : null,
              "walletconnect",
              "WalletConnect",
            );
          } else {
            saveConnection(null);
          }
        } catch {
          saveConnection(null);
        }
      })();
    } else {
      restoreTried.current = true;
    }
  }, [discovered, account, adopt, initWalletConnect]);

  const value: WalletContextValue = {
    account,
    chainId,
    provider,
    via,
    walletName,
    onBase,
    connecting,
    connectError,
    discovered,
    wcUri,
    wcPending,
    peerWalletName,
    openWalletApp,
    checkSession,
    connectInjected,
    connectWalletConnect,
    cancelWalletConnect,
    disconnect,
    reconnect,
    switchToBase,
    openConnect: () => {
      setConnectError(null);
      setModalOpen(true);
    },
  };

  return (
    <WalletContext.Provider value={value}>
      {children}
      {modalOpen && (
        <ConnectModal
          onClose={() => {
            // Closing the panel mid-hand-off abandons the pairing.
            if (wcPending) cancelWalletConnect();
            setModalOpen(false);
          }}
        />
      )}
    </WalletContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Header button: Connect, or the connected address + network state
// ---------------------------------------------------------------------------

export function WalletButton() {
  const w = useWallet();
  if (!w.account) {
    return (
      <button
        type="button"
        onClick={w.openConnect}
        disabled={w.connecting}
        className="btn-accent px-4 py-2 text-[13px] disabled:opacity-60"
      >
        {w.connecting ? "Connecting…" : "Connect wallet"}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={w.openConnect}
      className="btn-ghost flex items-center gap-2 px-4 py-2 font-mono text-xs"
      aria-label={`Wallet ${w.account} — ${w.onBase ? "on Base" : "wrong network"}. Open wallet panel.`}
    >
      <span
        aria-hidden
        style={{ color: w.onBase ? "var(--green)" : "var(--red)" }}
      >
        ●
      </span>
      {shortAddr(w.account)}
      {!w.onBase && (
        <span className="hidden text-[var(--red)] min-[420px]:inline">
          · switch to Base
        </span>
      )}
    </button>
  );
}

// ---------------------------------------------------------------------------
// WalletConnect hand-off panel: shown while a pairing waits for the
// wallet's approval. The same URI several ways — QR for a second
// device, per-wallet hand-off rows for this device (MetaMask leads
// with its universal link as a genuine anchor; Rainbow and Bitget
// lead with their native schemes), second-try mechanisms when a
// tap doesn't take, and the raw wc: link / copy button for
// everything else.
// ---------------------------------------------------------------------------

function WcHandoffPanel({
  uri,
  onCancel,
}: {
  uri: string;
  onCancel: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  // Which wallet the user last tapped, and whether the tap failed
  // to leave the page. A hand-off that works backgrounds this page
  // within a beat; if we're still the visible page a few seconds
  // after the tap, the app didn't open (not installed, or the
  // shell blocked the jump) and the panel reveals the wallet's
  // other hand-off mechanisms as second tries.
  const [attempted, setAttempted] = useState<string | null>(null);
  const [stuck, setStuck] = useState(false);
  const stuckTimer = useRef<number | null>(null);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        // The wallet app took over — no fallback needed.
        if (stuckTimer.current) window.clearTimeout(stuckTimer.current);
        stuckTimer.current = null;
        setStuck(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (stuckTimer.current) window.clearTimeout(stuckTimer.current);
    };
  }, []);

  const noteAttempt = (name: string) => {
    setAttempted(name);
    setStuck(false);
    if (stuckTimer.current) window.clearTimeout(stuckTimer.current);
    stuckTimer.current = window.setTimeout(() => {
      if (document.visibilityState === "visible") setStuck(true);
    }, 2500);
  };

  const openWallet = (name: string, schemeHref: string) => {
    // Picking a wallet here is also the moment to record it as the
    // WalletConnect deeplink choice — from here on, the sign
    // client's per-request deeplink targets this app. (The
    // "Another wallet app" row matches no entry and records
    // nothing; adopt() re-records from the session peer name once
    // the pairing lands, whichever row was used.)
    const link = WC_WALLET_LINKS.find((l) => l.name === name);
    if (link) setWcDeepLinkChoice(link.name, link.schemeBase);
    noteAttempt(name);
    openInWalletApp(schemeHref);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(uri);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      // Clipboard is often unavailable in in-app webviews; show the
      // raw URI so it can still be long-pressed into a wallet.
      setCopyFailed(true);
    }
  };

  const walletRow = (
    key: string,
    name: string,
    blurb: string,
    onOpen: () => void,
  ) => (
    <button
      key={key}
      type="button"
      onClick={onOpen}
      className="btn-ghost flex w-full items-center gap-3 px-4 py-3 text-left text-sm"
    >
      <span
        aria-hidden
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-mono text-[11px]"
        style={{
          border: "1px solid var(--border)",
          color: "var(--accent)",
        }}
      >
        {name.slice(0, 1)}
      </span>
      <span className="flex-1">
        <span className="font-medium">{name}</span>
        <span className="block text-xs text-[var(--dim)]">{blurb}</span>
      </span>
      <span className="font-mono text-[11px] text-[var(--green)]">
        OPEN
      </span>
    </button>
  );

  // Same row as a genuine anchor: for universal-link hand-offs the
  // tap itself must be a real link navigation — that's what lets
  // the OS claim the link for the wallet app. The click still runs
  // the attempt bookkeeping so a tap that goes nowhere reveals
  // the second tries.
  const walletAnchorRow = (
    key: string,
    name: string,
    blurb: string,
    href: string,
    onTap: () => void,
  ) => (
    <a
      key={key}
      href={href}
      onClick={onTap}
      className="btn-ghost flex w-full items-center gap-3 px-4 py-3 text-left text-sm"
    >
      <span
        aria-hidden
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-mono text-[11px]"
        style={{
          border: "1px solid var(--border)",
          color: "var(--accent)",
        }}
      >
        {name.slice(0, 1)}
      </span>
      <span className="flex-1">
        <span className="font-medium">{name}</span>
        <span className="block text-xs text-[var(--dim)]">{blurb}</span>
      </span>
      <span className="font-mono text-[11px] text-[var(--green)]">
        OPEN
      </span>
    </a>
  );

  return (
    <div
      className="mt-2 px-4 py-4"
      style={{
        border: "1px solid var(--border)",
        borderRadius: 10,
        background: "var(--ink)",
      }}
    >
      <p className="text-sm font-medium">Scan, or open your wallet</p>
      <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
        On this phone, tap your wallet below — it opens in the app
        on its approval screen. Approve the connection there, then
        switch back to Pixelpad; the connection completes on its
        own, no browser page in between.
      </p>

      <div className="mt-4 flex justify-center">
        <div className="rounded-xl bg-white p-3">
          <QRCode value={uri} size={168} bgColor="#FFFFFF" fgColor="#0B0A10" />
        </div>
      </div>

      <div className="mt-4 space-y-2">
        {WC_WALLET_LINKS.map((l) =>
          l.primary === "universal"
            ? walletAnchorRow(
                l.rdns,
                l.name,
                "Opens the app to approve this connection",
                l.universalHref(uri),
                () => {
                  setWcDeepLinkChoice(l.name, l.schemeBase);
                  noteAttempt(l.name);
                },
              )
            : walletRow(
                l.rdns,
                l.name,
                "Opens the app to approve this connection",
                () => openWallet(l.name, l.schemeHref(uri)),
              ),
        )}
        {walletRow(
          "other",
          "Another wallet app",
          "Opens whichever wallet claims the WalletConnect link",
          () => openWallet("Another wallet app", uri),
        )}
      </div>

      {stuck && attempted && (
        <div
          className="mt-3 px-3 py-3"
          style={{
            border: "1px solid var(--border)",
            borderRadius: 10,
          }}
          role="status"
        >
          <p className="text-[13px] leading-relaxed">
            Still here? {attempted} didn't open — it may not be
            installed, or this browser blocked the jump. Same
            connection, different door:
          </p>
          {WC_WALLET_LINKS.filter((l) => l.name === attempted).map(
            (l) => (
              <div key={l.rdns} className="space-y-2">
                {l.primary === "universal" ? (
                  <button
                    type="button"
                    onClick={() => openWallet(l.name, l.schemeHref(uri))}
                    className="btn-ghost mt-2.5 flex w-full items-center justify-center px-4 py-2.5 text-xs"
                  >
                    Open {l.name} directly instead
                  </button>
                ) : (
                  <a
                    href={l.universalHref(uri)}
                    onClick={() => setWcDeepLinkChoice(l.name, l.schemeBase)}
                    className="btn-ghost mt-2.5 flex w-full items-center justify-center px-4 py-2.5 text-xs"
                  >
                    Try {l.name}'s universal link instead
                  </a>
                )}
                {l.legacyUniversalHref && (
                  <a
                    href={l.legacyUniversalHref(uri)}
                    onClick={() => setWcDeepLinkChoice(l.name, l.schemeBase)}
                    className="btn-ghost flex w-full items-center justify-center px-4 py-2.5 text-xs"
                  >
                    Try {l.name}'s other link instead
                  </a>
                )}
              </div>
            ),
          )}
          <p className="mt-2.5 text-[13px] leading-relaxed text-[var(--dim)]">
            Or scan the QR code above with the wallet on another
            device, or copy the connection link and paste it into
            your wallet's WalletConnect scanner.
          </p>
        </div>
      )}

      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => void copy()}
          className="btn-ghost flex-1 px-4 py-2.5 text-xs"
        >
          {copied ? "Copied" : "Copy connection link"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="btn-ghost flex-1 px-4 py-2.5 text-xs"
        >
          Cancel
        </button>
      </div>
      {copyFailed && (
        <p className="mt-3 break-all font-mono text-[11px] leading-relaxed text-[var(--dim)]">
          {uri}
        </p>
      )}
      <p className="mt-3 font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--dim)]">
        Waiting for approval<span className="px-blink">…</span>
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Connect modal: every angle in one panel
// ---------------------------------------------------------------------------

function ConnectModal({ onClose }: { onClose: () => void }) {
  const w = useWallet();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center p-4 pb-safe sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Connect wallet"
    >
      <button
        type="button"
        aria-label="Close connect panel"
        onClick={onClose}
        className="absolute inset-0"
        style={{ background: "rgba(4, 3, 8, 0.72)" }}
      />
      <div className="panel relative max-h-[85vh] w-full max-w-md overflow-y-auto p-6 sm:p-7">
        <div className="flex items-start justify-between gap-3">
          <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
            {w.account ? "Wallet" : "Connect wallet"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="btn-ghost px-3 py-1.5 text-xs"
          >
            ✕
          </button>
        </div>

        {w.account ? (
          <div className="mt-4">
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--dim)]">
              Connected{` · ${w.walletName ?? "wallet"}`}
            </p>
            <p className="mt-2 break-all font-mono text-sm">{w.account}</p>
            <p className="mt-3 font-mono text-xs">
              {w.onBase ? (
                <span className="text-[var(--green)]">
                  ● Base · chain 8453 — ready to trade
                </span>
              ) : (
                <span className="text-[var(--red)]">
                  ● Wrong network — Pixelpad trades on Base (8453)
                </span>
              )}
            </p>
            {!w.onBase && (
              <button
                type="button"
                onClick={() => void w.switchToBase()}
                className="btn-accent mt-4 w-full px-4 py-3 text-sm"
              >
                Switch to Base
              </button>
            )}
            <button
              type="button"
              onClick={() => void w.disconnect()}
              className="btn-ghost mt-3 w-full px-4 py-3 text-sm"
            >
              Disconnect
            </button>
          </div>
        ) : (
          <div className="mt-4">
            <p className="text-sm leading-relaxed text-[var(--dim)]">
              Your wallet, your keys — connecting only shares your
              address and lets Pixelpad ask your wallet to sign. Pick
              whichever way fits where you're reading this:
            </p>

            {w.discovered.length > 0 && (
              <div className="mt-5">
                <p className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                  Detected in this browser
                </p>
                <div className="mt-2 space-y-2">
                  {w.discovered.map((d) => (
                    <button
                      key={d.uuid}
                      type="button"
                      disabled={w.connecting}
                      onClick={() => void w.connectInjected(d)}
                      className="btn-ghost flex w-full items-center gap-3 px-4 py-3 text-left text-sm disabled:opacity-60"
                    >
                      {d.icon ? (
                        <img
                          src={d.icon}
                          alt=""
                          className="h-6 w-6 shrink-0 rounded-md"
                        />
                      ) : (
                        <span
                          aria-hidden
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-mono text-[11px]"
                          style={{
                            border: "1px solid var(--border)",
                            color: "var(--accent)",
                          }}
                        >
                          {d.name.slice(0, 1)}
                        </span>
                      )}
                      <span className="flex-1 font-medium">{d.name}</span>
                      <span className="font-mono text-[11px] text-[var(--green)]">
                        CONNECT
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-5">
              <p className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                Any wallet — scan or tap
              </p>
              {!WALLETCONNECT_PROJECT_ID ? (
                <div
                  className="mt-2 px-4 py-3"
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 10,
                    background: "var(--ink)",
                  }}
                >
                  <p className="text-sm">
                    <span className="font-medium">WalletConnect</span>{" "}
                    <span className="status-planned">○ Setup needed</span>
                  </p>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--dim)]">
                    QR-code connect needs a WalletConnect project ID —
                    free, but it needs a project ID created at
                    cloud.reown.com. Until one is set, the pad can't
                    offer a same-device hand-off here.
                  </p>
                </div>
              ) : w.wcPending && w.wcUri ? (
                <WcHandoffPanel
                  uri={w.wcUri}
                  onCancel={w.cancelWalletConnect}
                />
              ) : (
                <div className="mt-2 space-y-2">
                  <button
                    type="button"
                    disabled={w.connecting}
                    onClick={() => void w.connectWalletConnect()}
                    className="btn-ghost flex w-full items-center gap-3 px-4 py-3 text-left text-sm disabled:opacity-60"
                  >
                    <span
                      aria-hidden
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-mono text-[11px]"
                      style={{
                        border: "1px solid var(--border)",
                        color: "var(--accent)",
                      }}
                    >
                      W
                    </span>
                    <span className="flex-1">
                      <span className="font-medium">WalletConnect</span>
                      <span className="block text-xs text-[var(--dim)]">
                        {w.wcPending
                          ? "Preparing the connection link…"
                          : "QR code, or open MetaMask / your wallet app right here"}
                      </span>
                    </span>
                    <span className="font-mono text-[11px] text-[var(--green)]">
                      {w.wcPending ? "…" : "CONNECT"}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {w.discovered.length === 0 && (
              <p className="mt-5 text-[13px] leading-relaxed text-[var(--dim)]">
                No wallet is built into this browser — in-app
                browsers often don't have one — so
                WalletConnect above is the way in: tap your wallet
                in the hand-off panel and approve in the app. On a
                desktop browser with a wallet extension, it shows
                under “Detected” instead.
              </p>
            )}

            {w.connectError && (
              <p role="alert" className="mt-4 text-sm font-medium text-[var(--red)]">
                {w.connectError}
              </p>
            )}
          </div>
        )}

        {w.account && w.connectError && (
          <p role="alert" className="mt-4 text-sm font-medium text-[var(--red)]">
            {w.connectError}
          </p>
        )}
      </div>
    </div>
  );
}
