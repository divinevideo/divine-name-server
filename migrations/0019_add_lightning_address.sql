-- ABOUTME: Tables behind Lightning addresses that pay into a user's own Cashu wallet.
-- ABOUTME: Adds two empty tables and their indexes; no existing table or row changes.

-- One row per account that has asked for a Lightning address: which mint to
-- request invoices from, and the wallet key those invoices are locked to.
-- Keyed by account, not by username, so a name that changes hands never
-- carries the previous owner's wallet with it.
CREATE TABLE IF NOT EXISTS lightning_wallets (
  pubkey TEXT PRIMARY KEY,
  mint_url TEXT NOT NULL,
  wallet_pubkey TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One row per invoice handed to a payer. The quote id is the only handle on a
-- payment until the recipient's wallet claims it, so a row is removed only
-- after the mint reports the quote unpaid and long past expiry, or well after
-- the recipient reports it claimed. `wallet_pubkey` records the key the quote
-- was locked to, which can differ from the account's current one.
CREATE TABLE IF NOT EXISTS lightning_mint_quotes (
  mint_url TEXT NOT NULL,
  quote_id TEXT NOT NULL,
  pubkey TEXT NOT NULL,
  wallet_pubkey TEXT NOT NULL,
  amount_sats INTEGER NOT NULL CHECK (amount_sats > 0),
  comment TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  collected_at INTEGER,
  checked_at INTEGER,
  PRIMARY KEY (mint_url, quote_id)
);

-- A recipient's open quotes, oldest first, and the per-recipient rate count.
CREATE INDEX IF NOT EXISTS idx_lightning_mint_quotes_owner
  ON lightning_mint_quotes (pubkey, collected_at, created_at);

-- The hourly cleanup: open quotes least recently checked, and old claimed ones.
CREATE INDEX IF NOT EXISTS idx_lightning_mint_quotes_cleanup
  ON lightning_mint_quotes (collected_at, checked_at, created_at);
