-- December 2026 EXP correction. User confirmed 500/message and 1000 first-chat
-- bonus were active since Nov 23, and requested 200/message plus 300 bonus
-- (500 total first message). No previous-month balances or YURA Points changed.
-- Only pre-hotfix chat history in closed, documented streams is used.
-- Outside those streams, reserve up to 1500 EXP for EACH recorded message:
-- an intentionally over-generous bound to preserve uncertain older accrual.
CREATE TABLE IF NOT EXISTS exp_repair_adjustments_20261229 AS
WITH RECURSIVE
cutoff AS (
  SELECT MIN(captured_at_utc) AS t FROM exp_repair_snapshot_20261229_accounts
),
streams AS (
  SELECT started_at_utc,ended_at_utc
  FROM accrual_streams,cutoff
  WHERE started_at_utc >= '2026-11-30T23:00:00'
    AND started_at_utc < '2026-12-31T23:00:00'
    AND ended_at_utc IS NOT NULL AND ended_at_utc > started_at_utc
    AND ended_at_utc <= cutoff.t
),
messages AS (
  SELECT m.message_id,m.login,m.sent_at_utc
  FROM stats_chat_messages m,cutoff
  WHERE m.sent_at_utc >= '2026-11-30T23:00:00'
    AND m.sent_at_utc < '2026-12-31T23:00:00'
    AND m.sent_at_utc < cutoff.t
),
matched AS (
  SELECT m.message_id,m.login,m.sent_at_utc,s.started_at_utc AS stream_key,
    ROW_NUMBER() OVER (PARTITION BY m.message_id ORDER BY s.started_at_utc DESC) AS match_rank
  FROM messages m
  JOIN streams s ON m.sent_at_utc>=s.started_at_utc AND m.sent_at_utc<s.ended_at_utc
  JOIN viewer_chat_qualification q ON q.login=m.login AND q.messages>=5
  WHERE (q.qualified_at='' OR m.sent_at_utc>=q.qualified_at)
    AND NOT EXISTS(SELECT 1 FROM exp_chat_awards e WHERE e.message_id=m.message_id)
),
ordered AS (
  SELECT message_id,login,stream_key,
    CAST(ROUND(julianday(sent_at_utc)*86400000) AS INTEGER) AS t_ms,
    ROW_NUMBER() OVER(PARTITION BY login,stream_key ORDER BY sent_at_utc,message_id) AS rn
  FROM matched WHERE match_rank=1
),
walk(login,stream_key,rn,last_ms,accepted) AS (
  SELECT login,stream_key,rn,t_ms,1 FROM ordered WHERE rn=1
  UNION ALL
  SELECT o.login,o.stream_key,o.rn,
    CASE WHEN o.t_ms-w.last_ms>=60000 THEN o.t_ms ELSE w.last_ms END,
    CASE WHEN o.t_ms-w.last_ms>=60000 THEN 1 ELSE 0 END
  FROM walk w JOIN ordered o ON o.login=w.login
    AND o.stream_key=w.stream_key AND o.rn=w.rn+1
),
covered AS (
  SELECT login,COUNT(*) AS covered_messages,SUM(accepted) AS cooldown_messages,
    COUNT(DISTINCT stream_key) AS covered_streams
  FROM walk GROUP BY login
),
outside AS (
  SELECT m.login,COUNT(*) AS outside_messages
  FROM messages m
  WHERE NOT EXISTS(SELECT 1 FROM ordered o WHERE o.message_id=m.message_id)
  GROUP BY m.login
),
raw AS (
  SELECT b.login,b.exp AS pre_hotfix_exp,m.base_exp AS december_start,
    MAX(0,b.exp-m.base_exp) AS december_gain,
    a.exp AS current_before,
    COALESCE(c.covered_messages,0) AS covered_messages,
    COALESCE(c.cooldown_messages,0) AS cooldown_messages,
    COALESCE(c.covered_streams,0) AS covered_streams,
    COALESCE(o.outside_messages,0) AS outside_messages,
    500*COALESCE(c.covered_messages,0)+1000*COALESCE(c.covered_streams,0) AS old_covered_expected,
    200*COALESCE(c.cooldown_messages,0)+300*COALESCE(c.covered_streams,0) AS new_covered_expected,
    1500*COALESCE(o.outside_messages,0) AS outside_reserve
  FROM exp_repair_snapshot_20261229_accounts b
  JOIN exp_repair_snapshot_20261229_monthly m ON m.login=b.login AND m.month_key='2026-12'
  JOIN accounts a ON a.login=b.login
  LEFT JOIN covered c ON c.login=b.login
  LEFT JOIN outside o ON o.login=b.login
),
plan AS (
  SELECT *,
    CASE WHEN current_before<pre_hotfix_exp OR strftime('%Y-%m','now','+1 hour')<>'2026-12'
      THEN 0
      ELSE MAX(0,MIN(old_covered_expected,MAX(0,december_gain-outside_reserve))-new_covered_expected)
    END AS planned_deduction
  FROM raw
)
SELECT *,0 AS applied_deduction,CAST(NULL AS TEXT) AS applied_at_utc,
  strftime('%Y-%m-%dT%H:%M:%fZ','now') AS prepared_at_utc
FROM plan;

CREATE UNIQUE INDEX IF NOT EXISTS idx_exp_repair_adjustments_20261229_login
ON exp_repair_adjustments_20261229(login COLLATE NOCASE);

-- CAS guard preserves every EXP award since the previous hotfix snapshot
-- and skips an account if its state changed during preparation.
UPDATE accounts
SET exp=exp-(SELECT p.planned_deduction FROM exp_repair_adjustments_20261229 p WHERE p.login=accounts.login),
    last_write_utc=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE EXISTS(
  SELECT 1 FROM exp_repair_adjustments_20261229 p
  WHERE p.login=accounts.login AND p.applied_at_utc IS NULL
    AND p.planned_deduction>0 AND accounts.exp=p.current_before
    AND accounts.exp-p.planned_deduction>=p.december_start
);

UPDATE exp_repair_adjustments_20261229
SET applied_deduction=planned_deduction,applied_at_utc=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE applied_at_utc IS NULL AND planned_deduction>0
  AND EXISTS(SELECT 1 FROM accounts a WHERE a.login=exp_repair_adjustments_20261229.login
    AND a.exp=exp_repair_adjustments_20261229.current_before-exp_repair_adjustments_20261229.planned_deduction);

-- Keep every unrelated setting unchanged. First chat TOTAL is 200+300=500.
UPDATE meta SET value=json_set(value,'$.per_message',200,'$.first_message_bonus',300)
WHERE key='exp_settings_json' AND json_valid(value);

-- These read caches contain old EXP and must be rebuilt from authoritative rows.
DELETE FROM meta WHERE key IN (
  'read_snapshot_v1_accounts','read_snapshot_v1_ranking',
  'read_snapshot_v1_levels','read_snapshot_v1_levels_revision'
);
