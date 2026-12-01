-- Five unique recorded chat messages unlock automatic economy rewards.
-- Existing accounts, balances, EXP, transactions and monthly history stay intact.
CREATE TABLE IF NOT EXISTS viewer_chat_qualification (
  login TEXT PRIMARY KEY COLLATE NOCASE,
  messages INTEGER NOT NULL CHECK(messages BETWEEN 0 AND 5),
  qualified_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_viewer_chat_qualified ON viewer_chat_qualification(messages,login);
INSERT OR IGNORE INTO viewer_chat_qualification(login,messages,qualified_at)
SELECT login,MIN(5,SUM(n)),'' FROM (
  SELECT login,COUNT(*) n FROM stats_chat_messages GROUP BY login
  UNION ALL
  SELECT login,MAX(0,messages) n FROM stats_chat_baseline
) WHERE login<>'' GROUP BY login COLLATE NOCASE;
-- Duplicate INSERT OR IGNORE cannot advance the counter; cap writes at five.
CREATE TRIGGER IF NOT EXISTS viewer_chat_qualification_on_message
AFTER INSERT ON stats_chat_messages
WHEN NEW.login<>'' AND COALESCE((SELECT messages FROM viewer_chat_qualification WHERE login=NEW.login),0)<5
BEGIN
  INSERT INTO viewer_chat_qualification(login,messages,qualified_at)
  VALUES(NEW.login,1,'')
  ON CONFLICT(login) DO UPDATE SET
    messages=MIN(5,viewer_chat_qualification.messages+1),
    qualified_at=CASE WHEN viewer_chat_qualification.messages=4 THEN NEW.sent_at_utc
      ELSE viewer_chat_qualification.qualified_at END;
END;
