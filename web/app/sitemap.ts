import type { MetadataRoute } from "next";
import { CATEGORIES, LANGUAGES, LISTS, SITE_URL, isToolList, toolDataPath, toolHref, toolSortsFor, viewDataPath, viewHref, type ListId } from "@/lib/data";
import { readMeta } from "@/lib/server-data";
import { allPages, listsChangedAt } from "@/lib/items";
import { allKits } from "@/lib/kits";
import { sitemapEntries } from "@/lib/lastmod";

export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
  const paths = ["/", "/toolbox/", "/categories/", "/about/"];
  for (const c of CATEGORIES) paths.push(`/category/${c.id}/`);
  paths.push("/radar/", "/kits/", "/news/");
  for (const k of allKits()) paths.push(`/kit/${k.slug}/`);
  // List pages: [URL, data file] so each gets its own last change.
  const lists: [string, string][] = [];
  for (const c of CATEGORIES) if (c.id !== "other" && c.id !== "ai") lists.push([`/radar/${c.id}/`, `radar/${c.id}.json`]);
  for (const list of Object.keys(LISTS) as ListId[]) {
    if (isToolList(list)) {
      for (const s of toolSortsFor(list)) lists.push([toolHref(list, s.id), toolDataPath(list, s.id)]);
      continue;
    }
    const windows = LISTS[list].windows ?? [null];
    for (const w of windows) {
      lists.push([viewHref(list, w), viewDataPath(list, w)]);
      for (const c of CATEGORIES) lists.push([viewHref(list, w, c.id), viewDataPath(list, w, c.id)]);
      if (LISTS[list].hasLanguages && w) for (const l of LANGUAGES) lists.push([viewHref(list, w, "all", l.slug), viewDataPath(list, w, "all", l.slug)]);
    }
  }
  return sitemapEntries({
    siteUrl: SITE_URL,
    fallback: readMeta()?.generatedAt ?? new Date().toISOString(),
    paths,
    lists,
    pages: allPages(),
    listTimes: listsChangedAt(),
  });
}
