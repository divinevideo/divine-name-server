-- ABOUTME: Drops the retired, unused public reservation tables (divine-name-server#86)
-- ABOUTME: Neither spent_cashu_proofs nor reservation_tokens is queried by the Worker anymore

DROP TABLE IF EXISTS spent_cashu_proofs;
DROP TABLE IF EXISTS reservation_tokens;
