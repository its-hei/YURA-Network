-- One row per broadcast. No per-viewer history writes or new scheduled jobs.
CREATE TABLE IF NOT EXISTS accrual_streams (started_at_utc TEXT PRIMARY KEY, ended_at_utc TEXT DEFAULT NULL);
