// Sitemap entries with each URL's own lastmod (pipeline/src/lastmod.ts records the changes).
// No "@/" imports: web/test runs this under plain node.
import type { MetadataRoute } from "next";

export type SitemapInput = {
  siteUrl: string;
  /** Used where no change was recorded: the data time, as before. */
  fallback: string;
  /** Pages without a recorded time of their own (home, about, categories, ...). */
  paths: string[];
  /** List pages: [URL path, data file path ("/data/lists/..." or "lists/...")]. */
  lists: [string, string][];
  /** Item pages: path without slashes at the ends, and their last change. */
  pages: { p: string; ch?: string }[];
  /** List file under data/ -> last change (pages.json "lists"). */
  listTimes: Record<string, string>;
};

const dataKey = (dataPath: string) => dataPath.replace(/^\/?data\//, "");

export function sitemapEntries(i: SitemapInput): MetadataRoute.Sitemap {
  const urls = new Map<string, string | undefined>();
  // A URL listed twice keeps its newest recorded time.
  const add = (path: string, t: string | undefined) => {
    const had = urls.get(path);
    if (!urls.has(path) || (t && (!had || t > had))) urls.set(path, t);
  };
  for (const p of i.paths) add(p, undefined);
  for (const [path, file] of i.lists) add(path, i.listTimes[dataKey(file)]);
  for (const p of i.pages) add(`/${p.p}/`, p.ch);
  return [...urls].map(([path, t]) => ({
    url: `${i.siteUrl}${path}`,
    lastModified: t ?? i.fallback,
    changeFrequency: "hourly",
    priority: path === "/" ? 1 : path.split("/").filter(Boolean).length === 1 ? 0.9 : 0.6,
  }));
}
