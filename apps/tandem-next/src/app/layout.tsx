import type { Metadata } from "next";
import { Analytics } from "@vercel/analytics/next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { LINK_PREVIEW, SITE_URL } from "@/lib/site";

// JetBrains Mono carries the landing page, which is set like the terminal pane,
// and commands, tool names and ticket ids everywhere; 700 is the bold the
// hero's terminal draws. Inter carries the docs' prose. Both are self-hosted by
// next/font at build time, so nothing is fetched from Google at runtime. The
// page is dark-only (color-scheme: dark).
const sans = Inter({ subsets: ["latin"], weight: "variable", variable: "--font-sans", display: "swap" });
const mono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  variable: "--font-mono",
  display: "swap",
});

const TITLE = "Tandem · trust the code agents write";
const DESCRIPTION =
  "Agents write code faster than you can read it. Tandem checks every commit by script before it lands: your rules and the ticket's own check, with no model deciding. Runs locally: one Go binary and one SQLite file in ~/.tandem, no accounts.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  applicationName: "Tandem",
  robots: { index: true, follow: true },
  alternates: { canonical: "/" },
  icons: { icon: "/favicon.svg", apple: "/apple-touch-icon.png" },
  openGraph: {
    type: "website",
    siteName: "Tandem",
    title: TITLE,
    description: DESCRIPTION,
    url: "/",
    images: [LINK_PREVIEW],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: [LINK_PREVIEW],
  },
};

// Structured data: only claims the page itself makes.
const JSON_LD = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      name: "Tandem",
      alternateName: ["Tandem MCP"],
      url: `${SITE_URL}/`,
    },
    {
      "@type": "SoftwareApplication",
      name: "Tandem",
      applicationCategory: "DeveloperApplication",
      applicationSubCategory: "Checks and rules for coding agents / MCP server",
      operatingSystem: "macOS, Linux, Windows",
      url: `${SITE_URL}/`,
      description: DESCRIPTION,
      featureList: [
        "Rules (deny, ask, allow) are checked by script on every commit an agent finishes",
        "A ticket's own check command runs on the commit before it lands",
        "Rules suggested from the stack the repo already uses",
        "One git worktree per claimed ticket, and one commit when it lands",
        "Atomic claims: when two sessions go for the same task exactly one wins",
        "The board in a terminal: tdm",
        "Model Context Protocol server: Claude Code, Codex, Cursor, or any stdio MCP client",
        "Runs locally: one Go binary and one SQLite file, no accounts",
      ],
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <head>
        <meta name="theme-color" content="#0f0f11" />
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD) }} />
      </head>
      <body>
        {children}
        {/* Vercel Web Analytics: page views for tdmcli.dev, counted without cookies. Only this site loads it; the tool does not. */}
        <Analytics />
      </body>
    </html>
  );
}
