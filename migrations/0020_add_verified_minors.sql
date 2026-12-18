-- ABOUTME: Accounts the protected-minor registry has marked as minors, so they cannot receive Lightning payments.
-- ABOUTME: Adds one empty table; no existing table or row changes.

-- One row per account pubkey (lowercase hex) that relay-manager reports as
-- marked. It holds no username, case, reason or moderator: the account key and
-- when this service first heard of the mark. A row is removed when the mark is
-- lifted. Marking also removes the account's Lightning registration.
CREATE TABLE IF NOT EXISTS verified_minors (
  pubkey TEXT PRIMARY KEY,
  marked_at INTEGER NOT NULL
);
