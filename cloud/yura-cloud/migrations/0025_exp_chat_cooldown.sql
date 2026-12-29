-- Pre-correction backup: snapshots are read-only historical references,
-- never applied automatically and never include spendable YURA Points.
CREATE TABLE IF NOT EXISTS exp_repair_snapshot_20261229_accounts AS
SELECT login,exp,exp_stream,exp_stream_key,last_level_up_utc,last_exp_message_id,
       strftime('%Y-%m-%dT%H:%M:%fZ','now') AS captured_at_utc
FROM accounts;
CREATE TABLE IF NOT EXISTS exp_repair_snapshot_20261229_monthly AS
SELECT month_key,login,base_exp,end_exp,created_at_utc,
       strftime('%Y-%m-%dT%H:%M:%fZ','now') AS captured_at_utc
FROM vip_monthly_levels;

-- Durable per-viewer chat-only rolling 60s cooldown. Existing balances stay intact.
ALTER TABLE accounts ADD COLUMN last_exp_chat_awarded_at_utc TEXT NOT NULL DEFAULT '';
ALTER TABLE accounts ADD COLUMN last_exp_chat_stream_key TEXT NOT NULL DEFAULT '';

-- Preserve the last known chat award and current stream bonus state on upgrade.
UPDATE accounts
SET last_exp_chat_stream_key=exp_stream_key,
    last_exp_chat_awarded_at_utc=COALESCE(
      (SELECT sent_at_utc FROM stats_chat_messages WHERE message_id=accounts.last_exp_message_id LIMIT 1),'')
WHERE last_exp_message_id<>'';

-- New exact audit trail: one row per successful EXP chat award (not per message).
-- A trigger makes the ledger and account update atomic, including retries.
CREATE TABLE IF NOT EXISTS exp_chat_awards (
  message_id TEXT PRIMARY KEY,
  login TEXT NOT NULL COLLATE NOCASE,
  stream_key TEXT NOT NULL,
  awarded_at_utc TEXT NOT NULL,
  delta_exp INTEGER NOT NULL CHECK(delta_exp>0),
  first_message INTEGER NOT NULL CHECK(first_message IN (0,1)),
  exp_before INTEGER NOT NULL,
  exp_after INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exp_chat_awards_login_time ON exp_chat_awards(login,awarded_at_utc);
CREATE TRIGGER IF NOT EXISTS audit_exp_chat_award
AFTER UPDATE OF last_exp_chat_awarded_at_utc,last_exp_chat_stream_key ON accounts
WHEN NEW.last_exp_message_id<>'' AND NEW.last_exp_message_id<>OLD.last_exp_message_id
 AND NEW.exp>OLD.exp AND NEW.last_exp_chat_awarded_at_utc<>''
 AND (NEW.last_exp_chat_awarded_at_utc<>OLD.last_exp_chat_awarded_at_utc
      OR NEW.last_exp_chat_stream_key<>OLD.last_exp_chat_stream_key)
BEGIN
  INSERT INTO exp_chat_awards(message_id,login,stream_key,awarded_at_utc,delta_exp,first_message,exp_before,exp_after)
  VALUES(NEW.last_exp_message_id,NEW.login,NEW.last_exp_chat_stream_key,NEW.last_exp_chat_awarded_at_utc,
    NEW.exp-OLD.exp,CASE WHEN NEW.last_exp_chat_stream_key<>OLD.last_exp_chat_stream_key THEN 1 ELSE 0 END,
    OLD.exp,NEW.exp);
END;
