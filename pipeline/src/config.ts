// Tunable constants. score.ts constants are published on /methodology; keep them in sync.

export const MIN_STARS_LISTED = 50 // a repo appears in any list only with >= this many total stars
export const DAILY_MIN_STARS = 3 // daily_stats rows are written only for repos gaining >= this many stars that day
export const RISING_MAX_AGE_DAYS = 90
export const GEMS_MIN_STARS = 50
export const GEMS_MAX_STARS = 2000
export const GEMS_MIN_GAIN_7D = 20
export const GEMS_MIN_AGE_DAYS = 30 // fake-star lures are days old (2026-12-20 sample review)

export const RADAR_SIZE = 50
export const RADAR_RINGS = [5, 10, 15, 20] // centre → outer, by total stars within the radar set

// Tracked universe (A1: star gains come from GitHub star-count snapshots, see PLAN.md).
export const SEED_MIN_STARS = 5000 // every repo at or above this is tracked
export const NEW_REPO_MIN_STARS = 50 // repos created in the last RISING_MAX_AGE_DAYS at or above this are tracked
export const TRACK_MIN_STARS = 50 // GH Archive discoveries below this are not tracked
export const SEARCH_PAGES_PER_RUN = 100
export const DISCOVER_CAP = 3000 // GH Archive repos looked up per run
export const ENRICH_STALE_DAYS = 7
export const ENRICH_CAP = 2000
// Parallel GraphQL requests. GitHub allows ~60 s of GraphQL server time per minute and a 100-repo lookup
// takes ~2 s, so anything above 1 in flight just earns 60 s "slow down" pauses (measured 2026-10-17).
export const GITHUB_CONCURRENCY = 1
// Idle for this fraction of each request's duration before the next one, keeping well under the
// 60 s/min server-time cap (1 in flight with no gap still drew 3 × 60 s pauses).
export const GITHUB_PACE_FACTOR = 0.6

// Tiered snapshots (snapshot.ts): moving repos every run, quiet repos about once a day.
export const MOVING_MIN_DAY_GAIN = 3 // stars gained since the start of the UTC day that make a repo "moving"
export const MOVING_MIN_WEEK_GAIN = 10 // finalized stars over the last 6 days that make a repo "moving"
export const QUIET_RECHECK_HOURS = 20
export const QUIET_RUNS_PER_DAY = 5 // quiet repos checked per run = quiet total / this (6 runs/day leaves slack)

// 72 covers a 3-day outage in one run, clears the ~150-hour backlog in 3 runs, and costs ~22 s at
// ~0.3 s/hour, inside the ~2 spare minutes of the 30-minute job.
export const MAX_HOURS_PER_RUN = 72
export const FIRST_RUN_LOOKBACK_HOURS = 4

// D1 free limit is 100k rows written/day, split between the two jobs (each keeps its own count in KV):
// 55k (data) + 30k (discover) = 85k/day, leaving 15k headroom for migrations and retries.
export const D1_DAILY_WRITE_GUARD = 55_000 // data.yml
// Gap fill (gap-fill.ts): GitHub star-history calls per data run (1 REST call per repo, ~0.3 s each at
// concurrency 4 ≈ 1.5 min). The token has 5,000 REST calls/hour; stop while this many are still left.
export const GAP_FILL_CAP = 1000
export const GAP_FILL_CONCURRENCY = 4
export const GAP_FILL_REST_RESERVE = 500
// Left in data's D1 write guard for the day's later runs (enrich alone can write ~6k a run).
export const GAP_FILL_RESERVE_WRITES = 15_000
export const D1_DISCOVER_WRITE_GUARD = 30_000 // discover.yml (first MCP import spreads over ~3–4 days)
// Part of discover's daily share kept for repo linking and downloads while the first import is still running.
export const DISCOVER_RESERVE_WRITES = 12_000 // downloads: ~4.5k packages x DOWNLOAD_WRITE_FACTOR, plus growth
// Kept by resolve-repos for the steps after it, so its backlog can't use up the guard every day.
export const LATER_STEPS_RESERVE_WRITES = 8_000
// Rows D1 writes per row: the table plus each index touched (measured in workerd, 2026-12-17).
export const REPO_WRITE_FACTOR = 3 // full_name, enriched_at
export const TOOL_WRITE_FACTOR = 4 // slug, changed_at, tools_skill_repo (MCP servers and agents: 3)
export const TOOL_UPDATE_WRITE_FACTOR = 2 // changed_at
export const DOWNLOAD_WRITE_FACTOR = 2 // tool_downloads_recent
export const BEST_RANK_WRITE_FACTOR = 1 // best_ranks is WITHOUT ROWID: no separate key index

// Best ranks (phase 0 step 0.8, migrations/0007). Only ranks at or above this are recorded: the site shows
// 25 per page and the browser pages through up to 500, but a "best rank" badge only means something near
// the top, and 100 keeps the first run to ~10k writes (repo lists: 6 x 15 categories x 100 = 9,000;
// toolbox: 3 x (100 + 14 categories x 20 shown) = 1,140). Toolbox category pages show only 20, so
// they record 20. Steady state is only ranks that improve.
export const BEST_RANK_TOP_N = 100
export const BEST_RANK_WRITES_PER_RUN = 10_000
// Best ranks' share of data's 55k guard, per UTC day (counted in KV state). The data job's own writes
// are ~40k a day (roadmap_plan.md), so 10k leaves ~5k headroom: later runs' upsert-new and enrich (not
// optional) always fit. The first fill (~10.1k) takes two days; anything deferred resumes next run.
export const BEST_RANK_DAILY_WRITES = 10_000
// Never take data's guard below this, even inside the daily share: one run's enrich (ENRICH_CAP x REPO_WRITE_FACTOR).
export const BEST_RANK_RESERVE_WRITES = 6_000

// Sitemap lastmod (lastmod.ts, migrations/0006): page_changes is WITHOUT ROWID with no other index.
export const PAGE_CHANGE_WRITE_FACTOR = 1
// Most page_changes rows one data run writes. The first fill (~10.2k rows: ~10k item pages, ~200 lists)
// spreads over ~3 runs; a normal run writes far fewer.
export const PAGE_CHANGE_WRITES_PER_RUN = 5_000
// Left in the data job's guard for the day's later runs (enrich alone can write ~6k a run): lastmod
// only writes above this, and an item it skips is written by a later run.
export const PAGE_CHANGE_RESERVE_WRITES = 15_000
// The literal in migrations/0005: SQLite uses the partial index only when the query repeats it.
export const DOWNLOADS_INDEX_FLOOR = '2026-11-30'

// D1 free tier: 5M rows read/day for the whole account; both jobs together must stay under 4M.
// Worst case (2026-12-20; query costs measured in workerd at production table sizes):
//   data, 12 runs (6 + 6 backups): rollover 595k + history <=350k (capped by HISTORY_STEP_READ_CAP,
//                                  top-10k first + sitemap-eligible long-tail with gain > 0) +
//                                  downloads 128k, each once a day;
//                                  ~20k per run for changed rows                        = ~1.31M
//                                  best ranks: stored rows of the items in this run's top ranks,
//                                  by primary key, estimated <=~30k per run (not yet measured) = +~0.36M
//                                  page_changes key lookups, ~10.2k per run (lastmod.ts) = +~0.12M
//   discover, any number of runs:  1.4M a day + one last query of at most ~140k         = ~1.54M
//   total                                                                               = ~3.33M
// Not enforced: a data run that still fails after the rollover reads it again next time (+595k), and
// one that fails after the item pages also history and downloads (+1.07M in all). Since plan step 4,
// search failures no longer do that; a failing D1, KV or file write still can.
// The rollover reads all of daily_stats, which grows by ~10k rows a day (history by ~3k until it is 90
// days long). With no failed data run this passes 4M about mid-April 2027; with one failed rollover a
// day, about 17 Jan 2027; with two, about 21 Dec 2026. Best ranks (+~0.36M) bring each date ~2-5 weeks earlier.
export const HISTORY_STEP_READ_CAP = 350_000 // daily_stats reads/UTC day for item-pages (cached once/UTC day + tracked in KV state.historyReads across cache misses)
export const DISCOVER_DAILY_READ_CAP = 1_400_000 // all runs of a UTC day, counted in KV
export const DISCOVER_READ_CAP = 600_000 // one run
// Most one step may read, so a heavy step stops alone. In brackets: measured for a normal run (~470k in
// all); the slack is for tools growing. They add up to more than the run's cap: no run needs all of it.
export const DISCOVER_STEP_READ_CAPS = {
  'mcp-registry': 100_000, // [13k]
  downloads: 200_000, // [97k: one scan of tools]
  'resolve-repos': 280_000, // [152k: one scan of tools plus the sort]
  agents: 20_000, // [3k]
  skills: 40_000, // [10k]
  reclassify: 280_000, // [197k: one scan of tools, one of repos]
}

// Fake-star burst check (trust.ts). GitHub no longer shows who starred a repo, so a repo is flagged only
// when ONE finalized day has all of: a large jump (>= BURST_MIN_DAY_GAIN stars and >= BURST_BASELINE_MULTIPLE
// times its average day over the previous 30 days) AND almost no new forks AND almost no issues, PRs or
// pushes. A real launch or Hacker News day brings roughly 1 fork per 5-40 stars and a wave of issues, so
// demanding fewer than 1 of each per 100 stars keeps false positives low. Gap days, catch-up days and late
// rollovers are never judged, so a missed run can't trip it; owners can still clear a flag with `trusted`.
export const BURST_MIN_DAY_GAIN = 200
export const BURST_BASELINE_MULTIPLE = 10
export const BURST_STARS_PER_FORK = 100 // flag only with fewer than 1 new fork per this many new stars
export const BURST_STARS_PER_ACTIVITY = 100 // ...and fewer than 1 issue, PR or push per this many new stars
export const BURST_KEEP_DAYS = 30 // as long as the month list still counts those stars
// The first run of a day takes its snapshot before the rollover, so a rollover this many hours after
// 00:00 UTC has booked part of the next day onto the finalized one: treated as a catch-up day.
export const BURST_LATE_ROLLOVER_HOURS = 6

// History backfill (M16): the repos on the site's lists, 30 days back. Not scheduled (backfill.ts): GitHub refuses the star lists.
export const TRACKING_START = '2026-10-17' // our own daily history starts here; "since tracking" sums from it
export const BACKFILL_REPOS = 2000
export const BACKFILL_DAYS = 30
export const BACKFILL_MAX_PAGES_PER_REPO = 40 // 4,000 stars; busier repos get the most recent days only
export const BACKFILL_PAGES_PER_RUN = 800 // ~30 min of paced GraphQL inside the 2-hour discover job
export const BACKFILL_WRITES_PER_RUN = 8000
export const TOOL_REPO_MIN_STARS = 10 // a tool's GitHub repo joins star tracking at or above this
export const TOOL_REPO_LOOKUPS_PER_DAY = 3000
// Repo file-list checks per discover run. GITHUB_TOKEN allows 1,000 REST calls/hour; a GH_PAT 5,000.
export const TREE_SCANS_PER_RUN = Number(process.env.TREE_SCANS_PER_RUN ?? 900)
export const TOOL_REPO_RECHECK_DAYS = 7
export const SKILL_RETRY_DAYS = 7 // a repo GitHub could not list is tried again after this
export const OUT_FILE_LIMIT = 18_000 // Workers static assets limit is 20,000 files per version
export const FORMULA_VERSION = 1

// Job-based categories (PLAN v2 §1). Labels live in config/categories.json; ids must match it.
export const CATEGORIES = [
  'ai', 'devtools', 'frontend', 'backend', 'data', 'devops', 'security',
  'gamedev', 'product', 'marketing', 'productivity', 'research', 'business', 'other',
] as const
export type Category = (typeof CATEGORIES)[number]

// Radar quadrants are item types (PLAN v2 §1). Until the Toolbox exists every item is a repo.
export const QUADRANTS = ['Repos', 'Skills', 'MCP servers', 'Agents & plugins'] as const

export const VIEW_SIZE = 500 // items per list view file; the browser sorts and paginates these
