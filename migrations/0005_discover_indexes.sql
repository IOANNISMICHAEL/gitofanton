-- Partial indexes that keep both jobs under 4M D1 rows read a day (budget in pipeline/src/config.ts).
-- Partial on purpose: creating an index writes a row per indexed row, and the account may write 100k
-- rows a day. A full index on tools (~92k rows) could use that up and stop both jobs.

-- Read by latestDownloads(), which must repeat the literal (DOWNLOADS_INDEX_FLOOR). Covering: the
-- table's key (tool_id, week) is part of the index. No row was this recent on 2026-12-17, so creating it
-- writes next to nothing; after that, one extra write per downloads row (~4.5k a day).
CREATE INDEX IF NOT EXISTS tool_downloads_recent ON tool_downloads(week, downloads) WHERE week >= '2026-11-30';

-- Read by markRemoved(), which scanned all of tools. Indexes ~1.3k rows; MCP servers never match.
CREATE INDEX IF NOT EXISTS tools_skill_repo ON tools(repo_id) WHERE type IN ('skill', 'plugin') AND status != 'removed';
