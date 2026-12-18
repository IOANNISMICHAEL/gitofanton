import { test } from "node:test";
import assert from "node:assert/strict";
import { sitemapEntries, type SitemapInput } from "../lib/lastmod.ts";

const FALLBACK = "2026-12-18T10:00:00.000Z";
const input: SitemapInput = {
  siteUrl: "https://example.test",
  fallback: FALLBACK,
  paths: ["/", "/about/"],
  lists: [
    ["/trending/", "/data/lists/trending/week/all.json"],
    ["/trending/month/", "/data/lists/trending/month/all.json"],
    ["/radar/data/", "radar/data.json"],
  ],
  pages: [
    { p: "repo/a/one", ch: "2026-12-01T04:17:00.000Z" },
    { p: "repo/b/two", ch: "2026-12-15T16:17:00.000Z" },
    { p: "mcp/new/one" },
  ],
  listTimes: { "lists/trending/week/all.json": "2026-12-17T20:17:00.000Z", "radar/data.json": "2026-12-16T00:17:00.000Z" },
};
const byUrl = (i: SitemapInput) => new Map(sitemapEntries(i).map((e) => [e.url.replace(i.siteUrl, ""), e.lastModified]));

test("item lastmod equals each item's changedAt, and differs between items", () => {
  const m = byUrl(input);
  assert.equal(m.get("/repo/a/one/"), "2026-12-01T04:17:00.000Z");
  assert.equal(m.get("/repo/b/two/"), "2026-12-15T16:17:00.000Z");
  assert.notEqual(m.get("/repo/a/one/"), m.get("/repo/b/two/"));
});

test("list lastmod comes from the list's own last change; data path prefix doesn't matter", () => {
  const m = byUrl(input);
  assert.equal(m.get("/trending/"), "2026-12-17T20:17:00.000Z");
  assert.equal(m.get("/radar/data/"), "2026-12-16T00:17:00.000Z");
});

test("no recorded change falls back to the data time", () => {
  const m = byUrl(input);
  assert.equal(m.get("/mcp/new/one/"), FALLBACK);
  assert.equal(m.get("/trending/month/"), FALLBACK);
  assert.equal(m.get("/about/"), FALLBACK);
});

test("a URL listed twice appears once, with its recorded time", () => {
  const entries = sitemapEntries({ ...input, paths: [...input.paths, "/trending/"] });
  const hits = entries.filter((e) => e.url.endsWith("/trending/"));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].lastModified, "2026-12-17T20:17:00.000Z");
  assert.equal(entries.find((e) => e.url === "https://example.test/")!.priority, 1);
});
