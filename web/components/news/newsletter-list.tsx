"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import type { News } from "@/lib/server-data";

const CATEGORY_LABELS: Record<string, string> = {
  "ai-labs": "AI Labs",
  engineering: "Engineering",
  media: "News & Media",
  community: "Community",
};

const PAGE_SIZE = 40;

/** Curated news posts (title, publication, date, link), filterable by category and source. */
export function NewsletterList({ news }: { news: News }) {
  const [category, setCategory] = useState<string | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);

  const sourceById = new Map(news.sources.map((s) => [s.id, s]));
  const categories = [...new Set(news.sources.map((s) => s.category).filter((c): c is string => Boolean(c)))];
  const visibleSources = category ? news.sources.filter((s) => s.category === category) : news.sources;

  const filtered = news.items.filter((i) => {
    if (source) return i.s === source;
    if (category) return sourceById.get(i.s)?.category === category;
    return true;
  });
  const shown = filtered.slice(0, limit);

  const pickCategory = (id: string | null) => {
    setCategory(id);
    setSource(null);
    setLimit(PAGE_SIZE);
  };

  const pickSource = (id: string | null) => {
    setSource(id);
    setLimit(PAGE_SIZE);
  };

  return (
    <div>
      {categories.length > 0 ? (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {[{ id: null as string | null, label: "All topics" }, ...categories.map((c) => ({ id: c, label: CATEGORY_LABELS[c] ?? c }))].map((c) => (
            <button
              key={c.id ?? "all-topics"}
              type="button"
              onClick={() => pickCategory(c.id)}
              className={cn(
                "rounded-md border px-2.5 py-1 text-xs font-medium",
                category === c.id && !source
                  ? "border-foreground bg-foreground text-background"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {c.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="mb-3 flex flex-wrap gap-1">
        {[{ id: null as string | null, name: "All sources" }, ...visibleSources].map((s) => (
          <button
            key={s.id ?? "all"}
            type="button"
            onClick={() => pickSource(s.id)}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-xs",
              source === s.id ? "border-foreground bg-foreground text-background" : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {s.name}
          </button>
        ))}
      </div>
      <ul className="divide-y divide-border">
        {shown.map((i) => (
          <li key={i.u}>
            <a href={i.u} target="_blank" rel="noopener" className="block py-3 hover:text-foreground">
              <span className="block text-foreground">{i.t}</span>
              {i.sum ? <span className="mt-0.5 line-clamp-2 block text-sm text-muted-foreground">{i.sum}</span> : null}
              <span className="mt-1 flex items-center gap-2 font-mono text-xs text-muted-foreground">
                <span>
                  {sourceById.get(i.s)?.name ?? i.s} · {i.d.slice(0, 10)}
                </span>
                {typeof i.sc === "number" ? (
                  <span className="rounded border border-border px-1.5 py-0.5 text-[11px] tabular-nums text-foreground/80">
                    {i.sc.toFixed(1)}
                  </span>
                ) : null}
              </span>
            </a>
          </li>
        ))}
      </ul>
      {filtered.length > shown.length ? (
        <button
          type="button"
          onClick={() => setLimit((n) => n + PAGE_SIZE)}
          className="mt-4 w-full rounded-md border border-border py-2 text-sm text-muted-foreground hover:border-foreground/40 hover:text-foreground"
        >
          Show more ({filtered.length - shown.length} remaining)
        </button>
      ) : null}
    </div>
  );
}
