-- READ ONLY. Known, closed streams only. Dates are Europe/Warsaw converted to UTC.
-- This is an estimate, NOT an instruction to deduct XP: historical rates and
-- complete stream/eligibility history must be confirmed before a correction.
WITH RECURSIVE
streams AS (
  SELECT started_at_utc,ended_at_utc
  FROM accrual_streams
  WHERE started_at_utc >= '2026-11-30T23:00:00'
    AND started_at_utc < '2026-12-31T23:00:00'
    AND ended_at_utc IS NOT NULL
    AND ended_at_utc > started_at_utc
),
ordered AS (
  SELECT m.login,s.started_at_utc AS stream_key,
    CAST(ROUND(julianday(m.sent_at_utc)*86400000) AS INTEGER) AS t_ms,
    ROW_NUMBER() OVER (
      PARTITION BY m.login,s.started_at_utc
      ORDER BY m.sent_at_utc,m.message_id
    ) AS rn
  FROM stats_chat_messages m
  JOIN streams s ON m.sent_at_utc >= s.started_at_utc
    AND m.sent_at_utc < s.ended_at_utc
  JOIN accounts a ON a.login=m.login
  JOIN viewer_chat_qualification q ON q.login=m.login AND q.messages>=5
  WHERE m.sent_at_utc >= '2026-11-30T23:00:00'
    AND m.sent_at_utc < '2026-12-31T23:00:00'
    AND (q.qualified_at='' OR m.sent_at_utc>=q.qualified_at)
    AND NOT EXISTS(SELECT 1 FROM exp_chat_awards e WHERE e.message_id=m.message_id)
    AND m.sent_at_utc < (SELECT MIN(captured_at_utc) FROM exp_repair_snapshot_20261229_accounts)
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
totals AS (
  SELECT login,COUNT(*) AS recorded_messages,SUM(accepted) AS cooldown_messages,
    COUNT(DISTINCT stream_key) AS covered_streams,
    MIN(stream_key) AS coverage_start,MAX(stream_key) AS coverage_last
  FROM walk GROUP BY login
)
SELECT t.login,t.covered_streams,t.recorded_messages,t.cooldown_messages,
  t.recorded_messages-t.cooldown_messages AS blocked_messages,
  (t.recorded_messages-t.cooldown_messages)*500 AS possible_excess_at_500,
  b.exp-m.base_exp AS actual_dec_gain_before_fix,
  t.coverage_start,t.coverage_last
FROM totals t
JOIN exp_repair_snapshot_20261229_accounts b ON b.login=t.login
LEFT JOIN exp_repair_snapshot_20261229_monthly m
  ON m.login=t.login AND m.month_key='2026-12'
ORDER BY possible_excess_at_500 DESC;
