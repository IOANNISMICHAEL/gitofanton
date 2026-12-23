import type { Metadata } from "next";
import Link from "next/link";
import { SiteShell } from "@/components/site-shell";
import { NeonCard } from "@/components/fx/neon-card";
import { HnLive } from "@/components/news/hn-live";
import { NewsletterList } from "@/components/news/newsletter-list";
import { readNews } from "@/lib/server-data";

const description =
  "Live Hacker News plus curated updates from AI labs, engineering blogs, and tech publications — OpenAI, Google DeepMind, Hugging Face, GitHub, Cloudflare, Latent Space, TechCrunch AI, and more.";

const RESOURCES = [
  { href: "/trending/", label: "Trending Repos", detail: "Top growing GitHub projects" },
  { href: "/rising/", label: "Fastest Rising", detail: "Breakout momentum this week" },
  { href: "/gems/", label: "Hidden Gems", detail: "Underrated high-signal tools" },
  { href: "/apps/", label: "Open-Source Apps", detail: "Installable releases by OS" },
  { href: "/toolbox/", label: "Toolbox & MCP", detail: "MCP servers, skills & agents" },
  { href: "/radar/", label: "Tech Radar", detail: "Rising tools by category" },
];

export const metadata: Metadata = {
  title: "News & Resources",
  description,
  alternates: { canonical: "/news/" },
  openGraph: {
    title: "News & Resources",
    description,
    url: "/news/",
    type: "website",
    siteName: "Git of Anton",
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "Git of Anton" }],
  },
};

export default function NewsPage() {
  const news = readNews();
  return (
    <SiteShell>
      <div className="mx-auto w-full max-w-[1200px] px-4 pb-20 pt-28 sm:px-6 lg:px-8">
        <h1 className="font-display text-6xl tracking-tight text-foreground text-glow sm:text-7xl">News &amp; Resources</h1>
        <p className="mt-4 max-w-2xl text-lg text-muted-foreground">{description}</p>
        <div className="mt-8 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {RESOURCES.map((r) => (
            <Link
              key={r.href}
              href={r.href}
              className="rounded-lg border border-border bg-card/40 px-4 py-3 transition-colors hover:border-foreground/40 hover:bg-card/80"
            >
              <span className="block text-sm font-medium text-foreground">{r.label} &rarr;</span>
              <span className="block text-xs text-muted-foreground">{r.detail}</span>
            </Link>
          ))}
        </div>
        <div className={`mt-8 grid gap-4 ${news?.items.length ? "lg:grid-cols-2" : ""}`}>
          <NeonCard as="section" className="p-5 sm:p-6">
            <h2 className="mb-4 font-display text-3xl text-foreground text-glow">Hacker News</h2>
            <HnLive />
          </NeonCard>
          {news?.items.length ? (
            <NeonCard as="section" className="p-5 sm:p-6">
              <h2 className="mb-4 font-display text-3xl text-foreground text-glow">AI &amp; Dev Publications</h2>
              <NewsletterList news={news} />
            </NeonCard>
          ) : null}
        </div>
      </div>
    </SiteShell>
  );
}
