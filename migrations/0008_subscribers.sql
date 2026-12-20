-- Email signups (phase 3, 3.4). Personal data: only what is needed, never published or exported.
--   email:      lowercased address (the key: a repeat signup changes nothing)
--   created_at: UTC ISO time of the first signup
--   status:     'pending' (no emails are sent yet; double opt-in comes with the first newsletter)
--   source:     site page path the form was on ('' = homepage)
-- WITHOUT ROWID: the primary key is the table, so a signup writes 1 row.
CREATE TABLE IF NOT EXISTS subscribers (
  email TEXT NOT NULL PRIMARY KEY,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
