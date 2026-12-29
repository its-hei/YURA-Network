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

class ExpChatCooldown(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(":memory:")
        self.db.executescript("""
        CREATE TABLE accounts(login TEXT PRIMARY KEY,exp INTEGER NOT NULL,exp_stream INTEGER NOT NULL,exp_stream_key TEXT NOT NULL,last_exp_message_id TEXT NOT NULL,last_level_up_utc TEXT NOT NULL DEFAULT '',last_write_utc TEXT NOT NULL DEFAULT '',points INTEGER NOT NULL DEFAULT 99);
        CREATE TABLE stats_chat_messages(message_id TEXT PRIMARY KEY,sent_at_utc TEXT);
        CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);
        CREATE TABLE vip_monthly_levels(month_key TEXT,login TEXT,base_exp INTEGER,end_exp INTEGER,created_at_utc TEXT);
        INSERT INTO vip_monthly_levels VALUES('2026-12','existing',5000,NULL,'2026-12-01T00:00:00Z');
        INSERT INTO meta VALUES('stream_live','1'),('stream_started_at_utc','stream-1');
        INSERT INTO accounts VALUES('viewer',1000,0,'','','','',99),('other',0,0,'','','','',99),('existing',5000,200,'stream-1','old','','',99);
        INSERT INTO stats_chat_messages VALUES('old','2026-12-29T12:00:00.000Z');
        """)
        self.db.executescript((ROOT/"migrations/0025_exp_chat_cooldown.sql").read_text())
        source=(ROOT/"src/index.ts").read_text(encoding="utf-8").split("async function awardExpForChat",1)[1].split("/* Lifetime public counts",1)[0]
        self.assertIn("nowMs - previousMs < 60000",source)
        self.sql=source.split("env.DB.prepare(`UPDATE accounts SET exp=?1",1)[1].split("`)",1)[0]
        self.sql="UPDATE accounts SET exp=?1"+self.sql
    def state(self,login):
        return self.db.execute("SELECT exp,exp_stream,exp_stream_key,last_exp_message_id,last_exp_chat_awarded_at_utc,last_exp_chat_stream_key FROM accounts WHERE login=?",(login,)).fetchone()
    def award(self,login,now,message,stream="stream-1",prior=None):
        exp,se,sk,msg,previous,previous_stream=prior or self.state(login)
        amount=500+(1000 if previous_stream!=stream else 0)
        return self.db.execute(self.sql,(exp+amount,(se if sk==stream else 0)+amount,stream,0,now,message,login,previous,previous_stream,exp,se,sk,msg)).rowcount
    def test_rolling_cooldown_per_viewer_and_audit(self):
        initial=self.state("viewer")
        self.assertEqual(self.award("viewer","2026-12-29T12:00:00.000Z","a"),1)
        self.assertEqual(self.award("viewer","2026-12-29T12:00:00.001Z","race",prior=initial),0)
        self.assertEqual(self.award("viewer","2026-12-29T12:00:59.999Z","b"),0)
        self.assertEqual(self.award("other","2026-12-29T12:00:01.000Z","other-a"),1)
        self.assertEqual(self.award("viewer","2026-12-29T12:01:00.000Z","c"),1)
        self.assertEqual(self.award("viewer","2026-12-29T12:01:59.999Z","d"),0)
        self.assertEqual(self.state("viewer")[0],3000)
        self.assertEqual(self.db.execute("SELECT delta_exp,first_message FROM exp_chat_awards WHERE login='viewer' ORDER BY awarded_at_utc").fetchall(),[(1500,1),(500,0)])
        self.assertEqual(self.db.execute("SELECT points FROM accounts WHERE login='viewer'").fetchone()[0],99)
    def test_upgrade_and_stream_transition(self):
        self.assertEqual(self.state("existing")[0],5000)
        self.assertEqual(self.db.execute("SELECT exp FROM exp_repair_snapshot_20261229_accounts WHERE login='existing'").fetchone()[0],5000)
        self.assertEqual(self.db.execute("SELECT base_exp FROM exp_repair_snapshot_20261229_monthly WHERE login='existing'").fetchone()[0],5000)
        self.assertEqual(self.award("existing","2026-12-29T12:00:30.000Z","too-soon"),0)
        self.assertEqual(self.award("existing","2026-12-29T12:01:00.000Z","after"),1)
        self.assertEqual(self.state("existing")[0],5500)
        self.db.execute("UPDATE meta SET value='stream-2' WHERE key='stream_started_at_utc'")
        self.assertEqual(self.award("existing","2026-12-29T12:01:01.000Z","new-stream","stream-2"),1)
        self.assertEqual(self.state("existing")[0],7000)
        self.assertEqual(self.db.execute("SELECT first_message FROM exp_chat_awards WHERE message_id='new-stream'").fetchone()[0],1)
        self.db.execute("UPDATE meta SET value='0' WHERE key='stream_live'")
        self.assertEqual(self.award("existing","2026-12-29T12:03:00.000Z","offline","stream-2"),0)


class DecemberExpRepair(unittest.TestCase):
    def test_conservative_repair_preserves_outside_history_points_and_later_exp(self):
        db=sqlite3.connect(":memory:")
        db.executescript("""
        CREATE TABLE accrual_streams(started_at_utc TEXT,ended_at_utc TEXT);
        INSERT INTO accrual_streams VALUES('2026-12-25T18:00:00.000Z','2026-12-25T19:00:00.000Z');
        CREATE TABLE stats_chat_messages(login TEXT,sent_at_utc TEXT,message_id TEXT);
        INSERT INTO stats_chat_messages VALUES
          ('exact','2026-12-25T18:00:00.000Z','a'),('exact','2026-12-25T18:00:59.999Z','b'),('exact','2026-12-25T18:01:00.000Z','c'),
          ('unknown','2026-12-25T18:00:00.000Z','d'),('unknown','2026-12-25T18:00:10.000Z','e'),('unknown','2026-12-20T19:05:00.000Z','outside'),
          ('guard','2026-12-25T18:00:00.000Z','f');
        CREATE TABLE accounts(login TEXT,exp INTEGER,last_write_utc TEXT,points INTEGER);
        INSERT INTO accounts VALUES('exact',3300,'',99),('unknown',3500,'',100),('guard',0,'',101);
        CREATE TABLE viewer_chat_qualification(login TEXT,messages INTEGER,qualified_at TEXT);
        INSERT INTO viewer_chat_qualification VALUES('exact',5,''),('unknown',5,''),('guard',5,'');
        CREATE TABLE exp_chat_awards(message_id TEXT);
        CREATE TABLE exp_repair_snapshot_20261229_accounts(login TEXT,exp INTEGER,captured_at_utc TEXT);
        INSERT INTO exp_repair_snapshot_20261229_accounts VALUES
          ('exact',3000,'2026-12-29T00:00:00.000Z'),('unknown',3500,'2026-12-29T00:00:00.000Z'),('guard',1500,'2026-12-29T00:00:00.000Z');
        CREATE TABLE exp_repair_snapshot_20261229_monthly(login TEXT,month_key TEXT,base_exp INTEGER);
        INSERT INTO exp_repair_snapshot_20261229_monthly VALUES('exact','2026-12',500),('unknown','2026-12',1000),('guard','2026-12',0);
        CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);
        INSERT INTO meta VALUES('exp_settings_json','{"per_message":500,"first_message_bonus":1000,"watchtime_per_10m":0,"sub_t1":1000}'),
          ('read_snapshot_v1_accounts','old-cache'),('unrelated','stay');
        """)
        sql=(ROOT/"migrations/0026_december_exp_repair.sql").read_text().replace("strftime('%Y-%m','now','+1 hour')<>'2026-12'","'2026-12'<>'2026-12'")
        db.executescript(sql)
        self.assertEqual(db.execute("SELECT login,exp,points FROM accounts ORDER BY login").fetchall(),
                         [('exact',1500,99),('guard',0,101),('unknown',3000,100)])
        self.assertEqual(db.execute("SELECT login,applied_deduction FROM exp_repair_adjustments_20261229 ORDER BY login").fetchall(),
                         [('exact',1800),('guard',0),('unknown',500)])
        self.assertEqual(db.execute("SELECT json_extract(value,'$.per_message'),json_extract(value,'$.first_message_bonus'),json_extract(value,'$.sub_t1') FROM meta WHERE key='exp_settings_json'").fetchone(),(200,300,1000))
        self.assertEqual(db.execute("SELECT value FROM meta WHERE key='unrelated'").fetchone(),('stay',))
        self.assertIsNone(db.execute("SELECT value FROM meta WHERE key='read_snapshot_v1_accounts'").fetchone())
        before=db.execute("SELECT login,exp,points FROM accounts ORDER BY login").fetchall()
        db.executescript(sql)
        self.assertEqual(db.execute("SELECT login,exp,points FROM accounts ORDER BY login").fetchall(),before)

if __name__=="__main__": unittest.main()
