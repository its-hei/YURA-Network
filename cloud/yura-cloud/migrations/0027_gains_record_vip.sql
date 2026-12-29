-- Keep the existing, operator-confirmed managed VIP (Gekon). Seed the
-- actual corrected monthly record, not a hard-coded EXP or historical award.
CREATE TABLE IF NOT EXISTS gains_record_vip (
  id INTEGER PRIMARY KEY CHECK(id=1),
  login TEXT NOT NULL COLLATE NOCASE,
  twitch_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  record_month TEXT NOT NULL,
  record_exp INTEGER NOT NULL CHECK(record_exp>=0),
  owned INTEGER NOT NULL DEFAULT 0 CHECK(owned IN (0,1)),
  cleanup_login TEXT NOT NULL DEFAULT '',
  cleanup_uid TEXT NOT NULL DEFAULT '',
  updated_at_utc TEXT NOT NULL
);
INSERT OR IGNORE INTO gains_record_vip(id,login,twitch_user_id,display_name,record_month,record_exp,owned,updated_at_utc)
SELECT 1,a.login,a.twitch_user_id,COALESCE(NULLIF(a.display_name,''),a.login),
  m.month_key,MAX(0,COALESCE(m.end_exp,a.exp)-m.base_exp),1,strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM accounts a JOIN vip_monthly_levels m ON m.login=a.login
WHERE a.login='wielki_gekon_expiciel' AND a.twitch_user_id<>''
  AND (m.end_exp IS NOT NULL OR m.month_key=(SELECT value FROM meta WHERE key='levels_active_month_key'))
ORDER BY MAX(0,COALESCE(m.end_exp,a.exp)-m.base_exp) DESC,m.month_key ASC LIMIT 1;
CREATE TABLE IF NOT EXISTS gains_record_vip_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  login TEXT NOT NULL, twitch_user_id TEXT NOT NULL,
  record_month TEXT NOT NULL, record_exp INTEGER NOT NULL,
  created_at_utc TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','granted','failed','unconfirmed'))
);
-- Index only the relevant purchase/gamble transactions, not watchtime accrual.
CREATE INDEX IF NOT EXISTS idx_transactions_point_history_stats ON transactions(login)
WHERE source IN ('pokemon','pokemon-slot','pokemon-trade','reward','redemption','redeem','purchase') OR reason GLOB 'gamble*';
DELETE FROM meta WHERE key='read_snapshot_v1_ranking';
