import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { Providers } from "./providers";

export const metadata: Metadata = {
  title: "Pixelpad — Zora coin launchpad on Base",
  description:
    "A Zora coin launchpad on Base: live feed, coin pages, on-site buys from your own wallet, and launch packs for the direct-deploy pipeline.",
  icons: { icon: "/pixelpad-profile.webp" },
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
