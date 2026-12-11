import pathlib
import sqlite3
import unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
class Qualification(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(":memory:")
        self.db.executescript("""
        CREATE TABLE stats_chat_messages(message_id TEXT PRIMARY KEY, login TEXT COLLATE NOCASE, sent_at_utc TEXT);
        CREATE TABLE stats_chat_baseline(login TEXT PRIMARY KEY COLLATE NOCASE, messages INTEGER);
        CREATE TABLE accounts(login TEXT PRIMARY KEY, points INTEGER);
        INSERT INTO accounts VALUES('lurker',500),('regular',1000);
        INSERT INTO stats_chat_baseline VALUES('regular',4),('veteran',50);
        INSERT INTO stats_chat_messages VALUES('old','regular','2026-11-30T00:00:00Z');
        """)
        self.db.executescript((ROOT/"migrations/0019_viewer_chat_qualification.sql").read_text())
    def count(self,login):
        return self.db.execute("SELECT messages,qualified_at FROM viewer_chat_qualification WHERE login=?",(login,)).fetchone()
    def message(self,i,login="new"):
        self.db.execute("INSERT OR IGNORE INTO stats_chat_messages VALUES(?,?,?)",(str(i),login,"2026-12-01T12:00:00Z"))
    def test_threshold_duplicate_and_persistence(self):
        for i in range(1,5):
            self.message(i)
            self.assertEqual(self.count("new"),(i,""))
        self.message(4)
        self.assertEqual(self.count("new"),(4,""))
        self.message(5)
        self.assertEqual(self.count("new"),(5,"2026-12-01T12:00:00Z"))
        self.message(6)
        self.assertEqual(self.count("new"),(5,"2026-12-01T12:00:00Z"))
    def test_backfill_and_preserve_balances(self):
        self.assertEqual(self.count("regular"),(5,""))
        self.assertEqual(self.count("veteran"),(5,""))
        self.assertIsNone(self.count("lurker"))
        self.assertEqual(self.db.execute("SELECT points FROM accounts WHERE login='lurker'").fetchone()[0],500)
    def test_case_insensitive_login(self):
        self.message(1,"New")
        self.message(2,"new")
        self.assertEqual(self.count("NEW"),(2,""))
    def test_broadcaster_exception_is_scoped_to_accrual_and_manual_join(self):
        source=(ROOT/"src/index.ts").read_text(encoding="utf-8")
        join=source.split('if (cmd === "!join") {',1)[1].split('if (state.mode === "jackpot")',1)[0]
        self.assertIn('knownBotLogin(login)',join)
        self.assertIn('event.chatter_user_id === env.TWITCH_BOT_USER_ID',join)
        self.assertIn('const isBroadcaster = event.chatter_user_id === env.TWITCH_BROADCASTER_ID;',join)
        self.assertIn('if (!isBroadcaster && !await viewerQualification(env,login,event.chatter_user_id)) return;',join)
        qualification=source.split('async function viewerQualification(',1)[1].split('async function qualificationBatch(',1)[0]
        self.assertIn('userId===env.TWITCH_BROADCASTER_ID)return null;',qualification)
        self.assertIn('messages>=5',qualification)
        self.assertIn('if(newMessage && (isAccrualBroadcaster || await viewerQualification(env,login,event.chatter_user_id)))',source)
        self.assertIn('if (!isAccrualBroadcaster) await awardExpForChat',source)
        self.assertIn('const effectiveRate = isAccrualBroadcaster ? rates.tier3_per_10m',source)
        self.assertIn('if(!isAccrualBroadcaster && !qualification)',source)
        self.assertIn('if (streamState.login && env.TWITCH_BROADCASTER_ID',source)
    def test_accrual_history_sql(self):
        db=sqlite3.connect(":memory:")
        db.executescript((ROOT/"migrations/0024_accrual_stream_history.sql").read_text())
        db.executescript("""
        CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);
        INSERT INTO meta VALUES('stream_started_at_utc','2026-12-11T12:00:00Z');
        CREATE TABLE transactions(login TEXT,display_name TEXT,delta INTEGER,reason TEXT,source TEXT,created_at_utc TEXT);
        CREATE INDEX idx_transactions_time ON transactions(created_at_utc);
        INSERT INTO transactions VALUES
          ('hei','Hei',2000,'presence accrual','cloud-cron','2026-12-11T12:10:00.000Z'),
          ('hei','Hei',50,'chat message','eventsub','2026-12-11T12:11:00.000Z'),
          ('hei','Hei',9999,'gamble win','eventsub','2026-12-11T12:12:00.000Z'),
          ('hei','Hei',50,'chat message','eventsub','2026-12-11T11:59:59.000Z'),
          ('viewer','Viewer',100,'chat message','eventsub','2026-12-11T12:12:00.000Z');
        """)
        source=(ROOT/"src/index.ts").read_text(encoding="utf-8")
        start=source.split('function accrualStreamStart',1)[1].split('env.DB.prepare("',1)[1].split('").bind',1)[0]
        end=source.split('function accrualStreamEnd',1)[1].split('env.DB.prepare(`',1)[1].split('`).bind',1)[0]
        totals=source.split('async function apiAccrualHistory',1)[1].split('env.DB.prepare(`SELECT LOWER(login)',1)[1].split('`).bind',1)[0]
        db.execute(start,('2026-12-11T12:00:00Z',))
        db.execute(end,('2026-12-11T13:00:00.000Z',))
        db.execute(end,('2026-12-11T13:05:00.000Z',))
        window=db.execute('SELECT started_at_utc,ended_at_utc FROM accrual_streams').fetchone()
        self.assertEqual(window,('2026-12-11T12:00:00.000Z','2026-12-11T13:00:00.000Z'))
        self.assertEqual(db.execute('SELECT LOWER(login)'+totals,window).fetchall(),[('hei','Hei',2000,50,2050),('viewer','Viewer',0,100,100)])
if __name__=="__main__": unittest.main()
