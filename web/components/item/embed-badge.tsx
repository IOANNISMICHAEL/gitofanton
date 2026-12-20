import { NeonCard } from "@/components/fx/neon-card";
import { CopyCommand } from "@/components/item/copy-command";
import { SITE_URL } from "@/lib/data";

/** Badge URLs for an item page path ("repo/owner/name"); the Worker serves them (worker/src/badge.ts). */
export function badgeSnippets(p: string, name: string) {
  const page = `${SITE_URL}/${p}/`;
  const light = `${SITE_URL}/badge/${p}.svg`;
  const dark = `${light}?theme=dark`;
  const alt = `${name} on Git of Anton`.replace(/[\[\]"<>&]/g, "");
  return {
    page,
    light,
    dark,
    markdown: `[![${alt}](${light})](${page})`,
    html: `<a href="${page}"><picture><source media="(prefers-color-scheme: dark)" srcset="${dark}"><img alt="${alt}" src="${light}"></picture></a>`,
  };
}

export function EmbedBadge({ p, name }: { p: string; name: string }) {
  const s = badgeSnippets(p, name);
  // preview=1: the site's own preview is not counted as a badge load.
  return (
    <NeonCard as="section" className="p-5">
      <h2 className="mb-1 font-display text-2xl text-foreground text-glow">Embed badge</h2>
      <p className="mb-4 text-sm text-muted-foreground">Show the best rank this project has reached in your README. It links back to this page.</p>
      <div className="mb-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`/badge/${p}.svg?preview=1`} alt="" height={20} className="h-5 w-auto dark:hidden" />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`/badge/${p}.svg?theme=dark&preview=1`} alt="" height={20} className="hidden h-5 w-auto dark:block" />
      </div>
      <div className="space-y-3">
        <CopyCommand label="Markdown" cmd={s.markdown} />
        <CopyCommand label="HTML (light and dark)" cmd={s.html} />
      </div>
    </NeonCard>
  );
}
