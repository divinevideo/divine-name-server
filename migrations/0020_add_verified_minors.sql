-- ABOUTME: Accounts the protected-minor registry has marked as minors, so they cannot receive Lightning payments.
-- ABOUTME: Adds an empty table and guards new registrations and quotes against concurrent marking.

-- One row per account pubkey (lowercase hex) that relay-manager reports as
-- marked. It holds no username, case, reason or moderator: the account key and
-- when this service first heard of the mark. A row is removed when the mark is
-- lifted. Marking also removes the account's Lightning registration.
CREATE TABLE IF NOT EXISTS verified_minors (
  pubkey TEXT PRIMARY KEY,
  marked_at INTEGER NOT NULL
);

-- Enforce eligibility at the write itself, including requests that passed an
-- earlier eligibility check before the mark arrived. IGNORE gives the caller
-- the same zero-row result as the existing active-username/registration guard.
-- These triggers only exist after this migration, so older schemas keep working.
CREATE TRIGGER IF NOT EXISTS reject_verified_minor_wallet
BEFORE INSERT ON lightning_wallets
WHEN EXISTS (SELECT 1 FROM verified_minors WHERE pubkey = NEW.pubkey)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS reject_verified_minor_quote
BEFORE INSERT ON lightning_mint_quotes
WHEN EXISTS (SELECT 1 FROM verified_minors WHERE pubkey = NEW.pubkey)
BEGIN
  SELECT RAISE(IGNORE);
END;
