import type { Metadata } from "next";
import Link from "next/link";
import { ExternalLink, Package, Star } from "lucide-react";
import { SiteShell } from "@/components/site-shell";
import { NeonCard } from "@/components/fx/neon-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  APPS_ENABLED,
  APP_PLATFORMS,
  appPlatformLabel,
  appPlatformOf,
  appsHref,
  type AppEntry,
  type AppPlatformId,
} from "@/lib/apps";
import { SITE_URL, formatStars } from "@/lib/data";
import { readApps } from "@/lib/server-data";
import { cn } from "@/lib/utils";

const OG_IMAGE = { url: "/og.png", width: 1200, height: 630, alt: "Git of Anton" };

function describe(platform?: AppPlatformId) {
  if (!platform) {
    const title = "Best open-source apps this week";
    const description =
      "Installable open-source apps from GitHub's fastest-growing repositories across Android, iOS, macOS, Windows, and Linux. Updated daily.";
    return {
      heading: "Open-source apps",
      title,
      description,
      blurb: "Installable apps from our Trending, Rising, and Hidden Gems lists, sorted by weekly star gain.",
    };
  }
  const p = appPlatformOf(platform);
  const title = `Best open-source ${p.label} apps this week`;
  const description = `${p.blurb} Ranked by weekly star gain on GitHub. Updated daily.`;
  return {
    heading: `${p.label} apps`,
    title,
    description,
    blurb: p.blurb,
  };
}

export function appsMetadata(platform?: AppPlatformId): Metadata {
  const { title, description } = describe(platform);
  const url = appsHref(platform);
  return {
    title,
    description,
    ...(APPS_ENABLED ? {} : { robots: { index: false, follow: true } }),
    alternates: { canonical: url },
    openGraph: { title, description, url, type: "website", siteName: "Git of Anton", images: [OG_IMAGE] },
    twitter: { card: "summary_large_image", title, description, images: [OG_IMAGE.url] },
  };
}

function safeGithubUrl(url: string, repo: string): string {
  return url.startsWith("https://github.com/") ? url : `https://github.com/${repo}/releases`;
}

function AppCard({ app }: { app: AppEntry }) {
  const [owner, name] = app.n.split("/");
  const iconSrc = app.icon ?? app.a;
  const releaseUrl = safeGithubUrl(app.url, app.n);
  const initial = (name ?? app.n).slice(0, 1).toUpperCase();

  return (
    <NeonCard as="article" className="flex h-full flex-col p-5">
      <div className="flex items-start gap-3.5">
        {iconSrc ? (
          // Icons come from our /icon/ Worker route or GitHub avatars; next/image optimization is off in static export.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={iconSrc}
            alt=""
            width={48}
            height={48}
            loading="lazy"
            className="size-12 shrink-0 rounded-xl border border-border bg-muted object-contain"
          />
        ) : (
          <div
            aria-hidden
            className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-border bg-muted font-display text-xl text-foreground"
          >
            {initial}
          </div>
        )}

        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-medium leading-snug text-foreground" title={app.n}>
            {name ?? app.n}
          </h2>
          {owner ? <p className="truncate font-mono text-xs text-muted-foreground">{owner}</p> : null}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
            <span className="inline-flex items-center gap-1 text-foreground">
              <Star className="size-3.5" aria-hidden />
              {formatStars(app.s)}
            </span>
            {app.g > 0 ? (
              <span className="font-mono text-emerald-700 dark:text-emerald-400">
                +{formatStars(app.g)} <span className="text-muted-foreground">this week</span>
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <p className="mt-3 line-clamp-1 text-sm text-muted-foreground" title={app.d ?? undefined}>
        {app.d || "Open-source app on GitHub."}
      </p>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {app.platforms.map((p) => (
          <Badge key={p} variant="outline" className="font-normal text-muted-foreground">
            {appPlatformLabel(p)}
          </Badge>
        ))}
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 pt-4">
        <span className="truncate font-mono text-xs text-muted-foreground" title={`${app.tag} · ${app.released}`}>
          {app.tag}
        </span>
        <Button asChild variant="outline" size="sm">
          <a
            href={releaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Get ${name ?? app.n} on GitHub`}
          >
            Get it on GitHub
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </Button>
      </div>
    </NeonCard>
  );
}

export function AppsPage({ platform }: { platform?: AppPlatformId }) {
  const data = readApps();
  const allApps = data.apps ?? [];
  const filtered = platform ? allApps.filter((a) => a.platforms.includes(platform)) : allApps;
  const { heading, title, blurb } = describe(platform);
  const href = appsHref(platform);

  const counts: Record<AppPlatformId, number> = {
    android: 0,
    ios: 0,
    macos: 0,
    windows: 0,
    linux: 0,
  };
  for (const a of allApps) {
    for (const p of a.platforms) {
      if (p in counts) counts[p]++;
    }
  }

  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "ItemList",
      name: title,
      url: `${SITE_URL}${href}`,
      numberOfItems: filtered.length,
      itemListElement: filtered.slice(0, 50).map((app, i) => ({
        "@type": "ListItem",
        position: i + 1,
        item: {
          "@type": "SoftwareApplication",
          name: app.n.split("/")[1] ?? app.n,
          ...(app.d ? { description: app.d } : {}),
          applicationCategory: "UtilitiesApplication",
          operatingSystem: app.platforms.map((p) => appPlatformOf(p).os).join(", "),
          softwareVersion: app.tag,
          url: safeGithubUrl(app.url, app.n),
          ...(app.icon ? { image: `${SITE_URL}${app.icon}` } : {}),
          offers: {
            "@type": "Offer",
            price: "0",
            priceCurrency: "USD",
          },
        },
      })),
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Git of Anton", item: `${SITE_URL}/` },
        { "@type": "ListItem", position: 2, name: "Apps", item: `${SITE_URL}/apps/` },
        ...(platform
          ? [{ "@type": "ListItem", position: 3, name: appPlatformLabel(platform), item: `${SITE_URL}${href}` }]
          : []),
      ],
    },
  ];

  return (
    <SiteShell>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }}
      />
      <div className="mx-auto w-full max-w-[1100px] px-4 pb-20 pt-28 sm:px-6 lg:px-8">
        <header className="mb-8">
          <nav aria-label="Breadcrumb" className="mb-3 text-sm text-muted-foreground">
            <Link href="/" className="hover:text-foreground">Home</Link>
            <span aria-hidden> / </span>
            {platform ? (
              <>
                <Link href="/apps/" className="hover:text-foreground">Apps</Link>
                <span aria-hidden> / </span>
                <span className="text-foreground">{appPlatformLabel(platform)}</span>
              </>
            ) : (
              <span className="text-foreground">Apps</span>
            )}
          </nav>
          <h1 className="font-display text-5xl tracking-tight text-foreground text-glow sm:text-7xl">{heading}</h1>
          <p className="mt-4 max-w-2xl text-lg text-muted-foreground">{blurb}</p>
        </header>

        <nav aria-label="Platform" className="mb-8 flex flex-wrap gap-2 border-b border-border pb-4">
          <Link
            href="/apps/"
            aria-current={!platform ? "page" : undefined}
            className={cn(
              "rounded-full border px-4 py-1.5 text-sm transition-colors",
              !platform
                ? "border-foreground bg-foreground text-background"
                : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            All <span className="ml-1 font-mono text-xs opacity-75">{allApps.length}</span>
          </Link>
          {APP_PLATFORMS.map((p) => (
            <Link
              key={p.id}
              href={appsHref(p.id)}
              aria-current={platform === p.id ? "page" : undefined}
              className={cn(
                "rounded-full border px-4 py-1.5 text-sm transition-colors",
                platform === p.id
                  ? "border-foreground bg-foreground text-background"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {p.label} <span className="ml-1 font-mono text-xs opacity-75">{counts[p.id]}</span>
            </Link>
          ))}
        </nav>

        {filtered.length > 0 ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((app) => (
              <AppCard key={app.n} app={app} />
            ))}
          </div>
        ) : (
          <NeonCard className="flex flex-col items-center justify-center px-6 py-16 text-center">
            <Package className="mb-3 size-8 text-muted-foreground" aria-hidden />
            <h2 className="font-display text-2xl text-foreground">No apps listed yet</h2>
            <p className="mt-2 max-w-md text-sm text-muted-foreground">
              {platform
                ? `No ${appPlatformLabel(platform)} releases are currently in the app directory. Check back after the next daily data run.`
                : "No installable releases are currently in the app directory. Check back after the next daily data run."}
            </p>
          </NeonCard>
        )}
      </div>
    </SiteShell>
  );
}
