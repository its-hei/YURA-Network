import pathlib, sqlite3, unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
class ArchiveTest(unittest.TestCase):
 def test_archive_preserves_history_and_protected_accounts(self):
  db=sqlite3.connect(":memory:")
  db.executescript("""
  CREATE TABLE accounts(login TEXT PRIMARY KEY COLLATE NOCASE, points INTEGER);
  CREATE TABLE vip_monthly_levels(month_key TEXT,login TEXT COLLATE NOCASE,base_exp INTEGER,end_exp INTEGER,created_at_utc TEXT);
  CREATE TABLE viewer_chat_qualification(login TEXT PRIMARY KEY COLLATE NOCASE,messages INTEGER);
  CREATE TABLE jackpot_entries(login TEXT,session_id INTEGER);
  CREATE TABLE jackpot_sessions(id INTEGER,status TEXT);
  CREATE TABLE pokemon_trade_offers(status TEXT,seller_login TEXT,buyer_login TEXT);
  CREATE TABLE vip_permanent_awards(login TEXT,status TEXT);
  CREATE TABLE vip_monthly_awards(login TEXT,status TEXT);
  CREATE TABLE meta(key TEXT,value TEXT);
  CREATE TABLE transactions(login TEXT, delta INTEGER);
  INSERT INTO accounts VALUES('lurker',42),('regular',99),('escrow',77),('trade',55);
  INSERT INTO viewer_chat_qualification VALUES('regular',5),('lurker',4);
  INSERT INTO vip_monthly_levels VALUES('2026-11','lurker',10,20,'x'),('2026-11','regular',5,10,'x');
  INSERT INTO jackpot_sessions VALUES(1,'settling');
  INSERT INTO jackpot_entries VALUES('escrow',1);
  INSERT INTO pokemon_trade_offers VALUES('pending','trade','regular');
  INSERT INTO transactions VALUES('lurker',42);
  """)
  sql=(ROOT/"migrations/0020_archive_unqualified_viewers.sql").read_text()
  db.executescript(sql)
  self.assertEqual(db.execute("SELECT login FROM accounts ORDER BY login").fetchall(),[('escrow',),('regular',),('trade',)])
  self.assertEqual(db.execute("SELECT login,points FROM viewer_accounts_archive_v1").fetchall(),[('lurker',42)])
  self.assertEqual(db.execute("SELECT login FROM viewer_monthly_archive_v1").fetchall(),[('lurker',)])
  self.assertEqual(db.execute("SELECT login FROM vip_monthly_levels").fetchall(),[('regular',)])
  self.assertEqual(db.execute("SELECT delta FROM transactions").fetchone()[0],42)
  db.executescript(sql)
  self.assertEqual(db.execute("SELECT COUNT(*) FROM viewer_accounts_archive_v1").fetchone()[0],1)
if __name__=="__main__": unittest.main()
