import { formatStars } from "@/lib/data";

type Day = { d: string; v: number; kind: "stored" | "under3" | "gap" | "today" };

/**
 * Stars gained per day since tracking began. Finished days with fewer than 3 stars are not stored: they
 * show as a hairline labelled "under 3", never +0. Days a missed run left without data (`gaps`) are empty
 * slots, not zero bars.
 */
export function GrowthChart({ hist, gaps = [], today, asOf }: { hist: [string, number][]; gaps?: string[]; today: number; asOf: string }) {
  const todayDay = asOf.slice(0, 10);
  const known = new Map(hist);
  const gapSet = new Set(gaps);
  const first = [hist[0]?.[0], gaps[0]].filter((d): d is string => !!d && d < todayDay).sort()[0] ?? todayDay;
  const days: Day[] = [];
  for (let t = Date.parse(`${first}T00:00:00Z`); t <= Date.parse(`${todayDay}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    const v = known.get(d);
    if (d === todayDay) days.push({ d, v: today, kind: "today" });
    else if (v !== undefined) days.push({ d, v, kind: "stored" });
    else if (gapSet.has(d)) days.push({ d, v: 0, kind: "gap" });
    else days.push({ d, v: 0, kind: "under3" });
  }
  const max = Math.max(1, ...days.map((x) => x.v));
  const W = 720;
  const H = 160;
  const bw = Math.min(40, W / days.length);
  const hasGaps = days.some((x) => x.kind === "gap");
  const label = (x: Day) =>
    x.kind === "gap" ? `${x.d}: no data (missed run)` : x.kind === "under3" ? `${x.d}: under 3` : `${x.d}: +${x.v.toLocaleString("en-US")}${x.kind === "today" ? " (today so far)" : ""}`;
  return (
    <figure>
      <svg viewBox={`0 0 ${W} ${H + 24}`} className="h-auto w-full" role="img" aria-label={`Stars gained per day, ${days.length} days`}>
        {days.map((x, i) => {
          const left = i * bw + (W - bw * days.length);
          if (x.kind === "gap") {
            // No bar: an invisible hover target so the reason is still discoverable.
            return (
              <rect key={x.d} x={left} y={0} width={bw} height={H} fill="transparent">
                <title>{label(x)}</title>
              </rect>
            );
          }
          const h = x.kind === "under3" ? 1 : Math.max(1, (x.v / max) * H);
          return (
            <rect key={x.d} x={left + 1} y={H - h} width={Math.max(1, bw - 2)} height={h} className="fill-foreground" opacity={x.kind === "today" ? 0.45 : 0.85}>
              <title>{label(x)}</title>
            </rect>
          );
        })}
        <line x1={0} y1={H + 0.5} x2={W} y2={H + 0.5} className="stroke-border" />
        <text x={W - bw * days.length} y={H + 18} className="fill-muted-foreground font-mono" fontSize={12}>{days[0].d}</text>
        <text x={W} y={H + 18} textAnchor="end" className="fill-muted-foreground font-mono" fontSize={12}>today</text>
        <text x={W} y={12} textAnchor="end" className="fill-muted-foreground font-mono" fontSize={12}>max +{formatStars(max)}/day</text>
      </svg>
      <figcaption className="mt-2 text-xs text-muted-foreground">
        Stars gained per day since {first}; the lighter bar is today so far. Hairlines are days with under 3 stars
        {hasGaps ? "; empty slots are days with no data from a missed run" : ""}.
      </figcaption>
    </figure>
  );
}
