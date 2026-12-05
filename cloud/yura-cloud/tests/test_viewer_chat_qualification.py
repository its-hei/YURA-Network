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
    def test_manual_join_broadcaster_exception_does_not_change_accrual(self):
        source=(ROOT/"src/index.ts").read_text(encoding="utf-8")
        join=source.split('if (cmd === "!join") {',1)[1].split('if (state.mode === "jackpot")',1)[0]
        self.assertIn('knownBotLogin(login)',join)
        self.assertIn('event.chatter_user_id === env.TWITCH_BOT_USER_ID',join)
        self.assertIn('const isBroadcaster = event.chatter_user_id === env.TWITCH_BROADCASTER_ID;',join)
        self.assertIn('if (!isBroadcaster && !await viewerQualification(env,login,event.chatter_user_id)) return;',join)
        qualification=source.split('async function viewerQualification(',1)[1].split('async function qualificationBatch(',1)[0]
        self.assertIn('userId===env.TWITCH_BROADCASTER_ID)return null;',qualification)
        self.assertIn('messages>=5',qualification)
        self.assertIn('if(newMessage && await viewerQualification(env,login,event.chatter_user_id))',source)
if __name__=="__main__": unittest.main()
