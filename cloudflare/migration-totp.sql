-- Two-factor authentication columns (2026-12-07, opt-in).
--
-- For hand-run application to an existing database. The app does
-- NOT need this file: functions/api/_lib/db.js ensureTotpColumns()
-- adds the same columns lazily at runtime (the PRAGMA pattern every
-- lazy ensure in that file follows). This file exists to document
-- the change and for anyone who prefers to run it themselves.
--
-- Both account stores gain the same three columns:
--   totp_secret       TEXT NULL — base32 TOTP secret (NULL = off)
--   totp_enabled      INTEGER NOT NULL DEFAULT 0 — the login switch
--   totp_backup_codes TEXT NULL — JSON array of PBKDF2 records

ALTER TABLE admin_accounts ADD COLUMN totp_secret TEXT;
ALTER TABLE admin_accounts ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE admin_accounts ADD COLUMN totp_backup_codes TEXT;

ALTER TABLE customers ADD COLUMN totp_secret TEXT;
ALTER TABLE customers ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN totp_backup_codes TEXT;
