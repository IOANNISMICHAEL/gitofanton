-- Best rank ever reached per (item, list, category), recorded from 2026-12 on (phase 0 step 0.8).
-- Phase 1 badges read it; ranks from before this table existed cannot be recovered.
--   item:     'repo:<repos.id>' or 'tool:<tools.id>'
--   list:     'trending.today' | 'trending.week' | 'trending.month' | 'trending.all' | 'rising' | 'gems'
--             | 'skills.trending' | 'mcp.trending' | 'agents.trending'
--   category: 'all' or a category id (pipeline/src/config.ts CATEGORIES)
--   reached:  UTC day (YYYY-MM-DD) the best rank was first reached
-- WITHOUT ROWID: the primary key is the table, so an upsert writes 1 row (no separate key index).
-- The data job reads it by item (the key's first column), only for items in this run's top ranks.
CREATE TABLE IF NOT EXISTS best_ranks (
  item TEXT NOT NULL,
  list TEXT NOT NULL,
  category TEXT NOT NULL,
  best_rank INTEGER NOT NULL,
  reached TEXT NOT NULL,
  PRIMARY KEY (item, list, category)
) WITHOUT ROWID;
