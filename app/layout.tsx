import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { Providers } from "./providers";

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
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
