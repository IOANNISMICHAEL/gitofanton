-- Double opt-in confirmation tracking (phase 6, step 6).
-- Raw tokens (32 random bytes, base64url) appear only in email links; D1 stores only SHA-256 hex digests.
--   confirm_token: SHA-256 hash of the confirmation token (kept after confirm so re-clicks show "already subscribed")
--   token_expires: UTC ISO timestamp 48 hours after confirmation token issue (also enforces 10-min resend limit)
--   confirmed_at:  UTC ISO timestamp when the address was confirmed
--   confirm_sends: Lifetime count of confirmation emails issued for this address (capped at 5)
--   resend_synced: 1 once the confirmed address has been synced to the Resend segment, else 0 (retried pre-send)
ALTER TABLE subscribers ADD COLUMN confirm_token TEXT;
ALTER TABLE subscribers ADD COLUMN token_expires TEXT;
ALTER TABLE subscribers ADD COLUMN confirmed_at TEXT;
ALTER TABLE subscribers ADD COLUMN confirm_sends INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscribers ADD COLUMN resend_synced INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_subscribers_confirm_token
  ON subscribers (confirm_token)
  WHERE confirm_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_subscribers_resend_unsynced
  ON subscribers (resend_synced)
  WHERE status = 'confirmed' AND resend_synced = 0;
