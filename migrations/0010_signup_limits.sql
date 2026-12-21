-- Server-side signup rate limits (phase 7). Additive only so existing Workers keep running during deploy.
-- No raw IP address is stored: per-network keys are 'net:<hmac-sha256(daily_salt, network)>';
-- the site-wide counter uses key 'site'. Earlier UTC days are deleted on the first signup of a new day.
CREATE TABLE IF NOT EXISTS signup_limits (
  day TEXT NOT NULL,
  key TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (day, key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS signup_salts (
  day TEXT NOT NULL PRIMARY KEY,
  salt TEXT NOT NULL
) WITHOUT ROWID;
