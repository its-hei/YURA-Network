-- Reversible cleanup of economy accounts without five recorded chat messages.
-- Keep raw message history, transaction ledger, VIP awards, and Pokemon data.
CREATE TABLE IF NOT EXISTS viewer_accounts_archive_v1 AS
SELECT a.*, CAST('' AS TEXT) archived_at_utc FROM accounts a WHERE 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_viewer_accounts_archive_login ON viewer_accounts_archive_v1(login COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS viewer_monthly_archive_v1 AS
SELECT m.*, CAST('' AS TEXT) archived_at_utc FROM vip_monthly_levels m WHERE 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_viewer_monthly_archive_key ON viewer_monthly_archive_v1(month_key,login COLLATE NOCASE);

-- Do not remove a balance involved in an unsettled payout, trade or VIP award.
-- A protected account remains excluded from the public ranking until qualified.
INSERT OR IGNORE INTO viewer_accounts_archive_v1
SELECT a.*, strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM accounts a
WHERE NOT EXISTS(SELECT 1 FROM viewer_chat_qualification q WHERE q.login=a.login AND q.messages>=5)
AND NOT EXISTS(SELECT 1 FROM jackpot_entries e JOIN jackpot_sessions j ON j.id=e.session_id
 WHERE e.login=a.login AND j.status IN ('open','settling','refunding'))
AND NOT EXISTS(SELECT 1 FROM pokemon_trade_offers t WHERE t.status='pending'
 AND (t.seller_login=a.login OR t.buyer_login=a.login))
AND NOT EXISTS(SELECT 1 FROM vip_permanent_awards v WHERE v.login=a.login AND v.status='pending')
AND NOT EXISTS(SELECT 1 FROM vip_monthly_awards v WHERE v.login=a.login AND v.status='pending')
AND NOT EXISTS(SELECT 1 FROM meta WHERE key='yura_raffle_state_json'
 AND json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END,'$.active')=1);

INSERT OR IGNORE INTO viewer_monthly_archive_v1
SELECT m.*, strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM vip_monthly_levels m
JOIN viewer_accounts_archive_v1 b ON b.login=m.login
WHERE NOT EXISTS(SELECT 1 FROM viewer_chat_qualification q WHERE q.login=m.login AND q.messages>=5);
DELETE FROM vip_monthly_levels WHERE login IN (SELECT login FROM viewer_accounts_archive_v1)
 AND NOT EXISTS(SELECT 1 FROM viewer_chat_qualification q WHERE q.login=vip_monthly_levels.login AND q.messages>=5);
DELETE FROM accounts WHERE login IN (SELECT login FROM viewer_accounts_archive_v1)
 AND NOT EXISTS(SELECT 1 FROM viewer_chat_qualification q WHERE q.login=accounts.login AND q.messages>=5);
