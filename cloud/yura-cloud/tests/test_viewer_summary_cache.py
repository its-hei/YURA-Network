"""Stats hotfix: exact counters without repeated scans of historic chat."""
from pathlib import Path
import re, sqlite3
source=(Path(__file__).resolve().parents[1]/"src/index.ts").read_text()
summary=source.split("async function getChatSummary",1)[1].split("async function apiPointHistoryStats",1)[0]
viewer=source.split("async function buildViewerAnalytics",1)[1].split("async function apiYuraPublicStats",1)[0]
public=source.split("async function apiYuraPublicStats",1)[1].split("/* Channel roles",1)[0]
assert "stats_chat_messages" not in viewer and "stats_chat_messages" not in public
assert "viewer_analytics_attendance WHERE started_at_utc>=?1" in viewer
assert "getChatSummary(env)" in viewer and "getChatSummary(env)" in public
assert 'const ttl=(heavy?(live?30:120):key==="chat_summary_v2"?(live?15:60):(live?5:60))*60000;' in source
assert 'logCloudEvent(env, "CHAT"' not in source
assert 'const newMessage=await countStatisticsChat(env,event,login);' in source
assert 'SELECT value FROM meta WHERE key=\'viewer_analytics_started_at\'' in source
for route,key in (("apiViewerAnalytics","viewer_analytics_v2"),("apiPointHistoryStats","points_stats_v2")):
    method=source.split("async function "+route,1)[1].split("\n}",1)[0]
    assert method.index("requireBroadcasterToken") < method.index("readSharedSnapshot")
    assert '"'+key+'"' in method
sql=re.search(r'env.DB.prepare\(`(SELECT LOWER\(login\).*?GROUP BY LOWER\(login\))`\)',summary,re.S).group(1)
db=sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE stats_chat_messages(message_id TEXT PRIMARY KEY,twitch_user_id TEXT,login TEXT COLLATE NOCASE,display_name TEXT,sent_at_utc TEXT);
CREATE TABLE stats_chat_baseline(login TEXT PRIMARY KEY,messages INTEGER);
INSERT INTO stats_chat_baseline VALUES('alice',20),('legacy',7);
""")
db.executemany("INSERT INTO stats_chat_messages VALUES(?,?,?,?,?)",[(f'm{i}','1','Alice' if i%2 else 'alice','Alice','2026-12-29') for i in range(12000)])
high=db.execute("SELECT MAX(rowid) FROM stats_chat_messages").fetchone()[0]
assert db.execute(sql,(0,high)).fetchall()==[('alice',12000,'Alice','1','2026-12-29')]
db.executemany("INSERT OR IGNORE INTO stats_chat_messages VALUES(?,?,?,?,?)", [('m0','1','Alice','Alice','2026-12-30'),('new','1','Alice','Alice','2026-12-30'),('bob','2','Bob','Bob','2026-12-30')])
new_high=db.execute("SELECT MAX(rowid) FROM stats_chat_messages").fetchone()[0]
assert db.execute(sql,(high,new_high)).fetchall()==[('alice',1,'Alice','1','2026-12-30'),('bob',1,'Bob','2','2026-12-30')]
plan=' '.join(str(row) for row in db.execute("EXPLAIN QUERY PLAN "+sql,(high,new_high)))
assert 'SEARCH stats_chat_messages USING INTEGER PRIMARY KEY' in plan, plan
assert db.execute("SELECT message_id FROM stats_chat_messages WHERE rowid=?",(high,)).fetchone()==('m11999',)
db.execute("DELETE FROM stats_chat_messages WHERE rowid=?",(high,))
assert db.execute("SELECT message_id FROM stats_chat_messages WHERE rowid=?",(high,)).fetchone() is None
print("Chat summary: indexed incremental range, dedupe, case folding, anchor check, cached private/public routes PASS.")
