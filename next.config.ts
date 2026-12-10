import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Pixelpad is a client-heavy dapp: the wallet + buy flows run in the
  // browser, the API routes are thin live proxies over the Zora,
  // GeckoTerminal and Dexscreener public APIs.
  reactStrictMode: true,
};

export default nextConfig;
