import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Newsreader, Press_Start_2P } from "next/font/google";
import "./globals.css";
import { Providers } from "./providers";

// Google Fonts via next/font/google: the faces are downloaded at
// build time and served from Pixelpad's own domain — no runtime
// dependency on Google, no waiting on a third party in the
// visitor's browser. Same faces as the self-hosted plan
// (Newsreader variable serif + Press Start 2P seasoning).
const newsreader = Newsreader({
  subsets: ["latin", "latin-ext"],
  variable: "--font-newsreader",
  weight: ["300", "400", "500", "600"],
  style: ["normal", "italic"],
  display: "swap",
});

const pressStart2P = Press_Start_2P({
  subsets: ["latin", "latin-ext"],
  variable: "--font-pixel",
  weight: "400",
  display: "swap",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // viewport-fit: cover is what makes the safe-area insets real on
  // iPhone — without it, pt-safe / pb-safe read as 0 and content
  // can sit under the notch or the home indicator.
  viewportFit: "cover",
  themeColor: "#0b0a10",
};

export const metadata: Metadata = {
  title: "Pixelpad — Zora coin launchpad on Base",
  description:
    "A Zora coin launchpad on Base: live feed, coin pages, on-site buys from your own wallet, and launch packs for the direct-deploy pipeline.",
  // Logo served from Zora's CDN (same rocket as the PAD coin image) until
  // public/pixelpad-profile.webp can be uploaded to the repo (binary files
  // can't go through the snapshot push route).
  icons: { icon: "https://scontent-iad4-1.choicecdn.com/-/rs:fit:600:600/f:best/aHR0cHM6Ly9tYWdpYy5kZWNlbnRyYWxpemVkLWNvbnRlbnQuY29tL2lwZnMvYmFmeWJlaWFub3h0MjJiMmh1NGx1bWE3c25sYW1rdmpuc282ZWltZmtlamUyeHZ4ZzVlcG80MjdoZWk=" },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${newsreader.variable} ${pressStart2P.variable}`}
    >
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
