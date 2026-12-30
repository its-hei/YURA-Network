-- No historical counts are synthesized. New telemetry is deduplicated by Twitch event ID.
CREATE TABLE IF NOT EXISTS stats_viewer_commands(message_id TEXT PRIMARY KEY, login TEXT NOT NULL COLLATE NOCASE, recorded_at_utc TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_stats_viewer_commands_login ON stats_viewer_commands(login);
CREATE TABLE IF NOT EXISTS stats_viewer_timeouts(message_id TEXT PRIMARY KEY, login TEXT NOT NULL COLLATE NOCASE, recorded_at_utc TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_stats_viewer_timeouts_login ON stats_viewer_timeouts(login);
CREATE TABLE IF NOT EXISTS stats_viewer_sub_months(login TEXT PRIMARY KEY COLLATE NOCASE,twitch_user_id TEXT NOT NULL,months INTEGER NOT NULL CHECK(months>0),observed_at_utc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS gains_record_vip_history(login TEXT NOT NULL COLLATE NOCASE,display_name TEXT NOT NULL,record_month TEXT NOT NULL,record_exp INTEGER NOT NULL CHECK(record_exp>=0),updated_at_utc TEXT NOT NULL,PRIMARY KEY(login,record_month));
INSERT OR IGNORE INTO gains_record_vip_history SELECT login,display_name,record_month,record_exp,updated_at_utc FROM gains_record_vip;
INSERT OR IGNORE INTO meta(key,value) VALUES('stats_extra_started_at_utc',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
DELETE FROM meta WHERE key IN ('read_snapshot_v1_public_stats','read_snapshot_v1_ranking');
