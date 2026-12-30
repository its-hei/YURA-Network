-- Additive telemetry only; no changes to balances, EXP, VIP or existing history.
INSERT OR IGNORE INTO meta(key,value) VALUES('viewer_analytics_started_at',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
CREATE TABLE IF NOT EXISTS viewer_analytics_streams (
  started_at_utc TEXT PRIMARY KEY,
  first_sample_utc TEXT NOT NULL,
  last_sample_utc TEXT NOT NULL,
  max_gap_seconds INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS viewer_analytics_attendance (
  started_at_utc TEXT NOT NULL,
  login TEXT NOT NULL,
  last_seen_utc TEXT NOT NULL,
  PRIMARY KEY(started_at_utc,login)
);
CREATE INDEX IF NOT EXISTS viewer_analytics_attendance_login ON viewer_analytics_attendance(login,started_at_utc);
CREATE TABLE IF NOT EXISTS viewer_analytics_daily_watch (
  day TEXT NOT NULL, login TEXT NOT NULL,
  seconds INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day,login)
);
