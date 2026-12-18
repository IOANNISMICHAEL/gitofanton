-- Sitemap lastmod (phase 0 step 12, pipeline/src/lastmod.ts): when each item page and list last really
-- changed. Item: description, category, last commit day, or stars moving 1% or more from `stars`. List:
-- its members or their order. The data job reads only the keys of the current pages and lists (primary
-- key lookups) and writes only rows that changed.
-- WITHOUT ROWID and no other index: one row written per change. Creating the table writes nothing.
CREATE TABLE IF NOT EXISTS page_changes (
  key TEXT PRIMARY KEY,      -- 'repo:<repo id>', 'tool:<tool id>', 'list:<file under web/public/data>'
  hash TEXT NOT NULL,        -- lastmod.ts itemHash / listHash
  stars INTEGER,             -- items: stars at the last recorded change; lists: NULL
  changed_at TEXT NOT NULL   -- ISO time of the last recorded change
) WITHOUT ROWID;
