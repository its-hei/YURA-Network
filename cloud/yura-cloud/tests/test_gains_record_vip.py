import sqlite3,re,pathlib
root=pathlib.Path(__file__).resolve().parents[1]
s=(root/'src/index.ts').read_text()
db=sqlite3.connect(':memory:')
db.row_factory=sqlite3.Row
db.executescript((root/'migrations/0001_initial.sql').read_text())
if 'exp' not in [r[1] for r in db.execute('PRAGMA table_info(accounts)')]: db.execute('ALTER TABLE accounts ADD COLUMN exp INTEGER NOT NULL DEFAULT 0')
# Use actual table schema for monthly and permanent VIP. Qualification and manual exclusion schema simplified to relevant columns.
db.executescript((root/'migrations/0007_vip_levels_gamble.sql').read_text())
db.executescript('''CREATE TABLE viewer_chat_qualification(login TEXT PRIMARY KEY,messages INTEGER);
CREATE TABLE IF NOT EXISTS monthly_vip_exclusions(login TEXT PRIMARY KEY);''')
for login,uid,exp,base in [('wielki_gekon_expiciel','1',103740,53560),('hikari_katari','2',59170,15570),('mod','3',80000,0),('botrix123','4',90000,0),('permanent','5',200000,0),('excluded','6',300000,0)]:
 db.execute('INSERT INTO accounts(login,twitch_user_id,display_name,exp,created_at_utc,last_write_utc) VALUES(?,?,?,?,?,?)',(login,uid,login,exp,'2026-01-01','2026-12-29'))
 db.execute("INSERT INTO vip_monthly_levels(month_key,login,base_exp,created_at_utc) VALUES('2026-12',?,?,?)",(login,base,'2026-11-30'))
 db.execute('INSERT INTO viewer_chat_qualification VALUES(?,10)',(login,))
db.execute("INSERT INTO vip_monthly_levels VALUES('2026-11','wielki_gekon_expiciel',27410,53560,'2026-11-01')")
db.execute("INSERT INTO vip_permanent_awards(login,twitch_user_id,display_name,stake,won,chance_percent,roll_percent,status,created_at_utc) VALUES('permanent','5','permanent',100,1,1,0,'granted','2026-01-01')")
db.execute("INSERT INTO monthly_vip_exclusions(login,created_at_utc) VALUES('excluded','2026-01-01')")
db.execute("INSERT INTO meta(key,value) VALUES('levels_active_month_key','2026-12')")
mig=(root/'migrations/0027_gains_record_vip.sql').read_text()
db.executescript(mig);db.executescript(mig)
state=db.execute('SELECT * FROM gains_record_vip').fetchone()
assert state['login']=='wielki_gekon_expiciel' and state['record_exp']==50180 and state['owned']==1
q=re.search(r'const result=await env\.DB\.prepare\(`(WITH scores AS .*?)`\)',s,re.S).group(1)
rows=db.execute(q,('2026-12','owner','bot')).fetchall()
assert {x['login'] for x in rows}=={'wielki_gekon_expiciel','hikari_katari','mod','botrix123'}
assert next(x['gain_exp'] for x in rows if x['login']=='wielki_gekon_expiciel')==50180
# New month: freeze old gain and compare active month without resetting slot.
db.execute("UPDATE vip_monthly_levels SET end_exp=(SELECT exp FROM accounts WHERE accounts.login=vip_monthly_levels.login) WHERE month_key='2026-12'")
db.execute("INSERT INTO vip_monthly_levels VALUES('2027-01','hikari_katari',59170,NULL,'2027-01-01')")
db.execute("UPDATE accounts SET exp=109351 WHERE login='hikari_katari'")
rows=db.execute(q,('2027-01','owner','bot')).fetchall()
assert next(x['gain_exp'] for x in rows if x['login']=='hikari_katari')==50181
assert db.execute('SELECT record_exp FROM gains_record_vip').fetchone()[0]==50180
# Point history: purchases, market buys, ordinary and crit gamble; omit refunds/admin.
for source,reason,delta in [('pokemon','pokeroll',-5000),('pokemon-slot','Pokemon slot 1',-30000),('pokemon-trade','Pokemon Market: zakup',-1000),('chat','gamble',200),('chat','gamble crit win x2',400),('chat','gamble',-100),('chat-admin','remove by owner',-10000),('jackpot','Jackpot entry',-100),('jackpot','Jackpot refund',100),('eventsub','chat message',50)]:
 db.execute("INSERT INTO transactions(login,delta,balance_after,reason,source,created_at_utc) VALUES('hikari_katari',?,0,?,?,'2026-12-29')",(delta,reason,source))
q2=re.search(r'const rows=await env\.DB\.prepare\(`(SELECT login,\n    SUM\(CASE WHEN delta<0 .*?GROUP BY login)`\)',s,re.S).group(1)
r=db.execute(q2).fetchone()
assert tuple(r)==('hikari_katari',36000,2,1,100),tuple(r)
assert 'idx_transactions_point_history_stats' in str([tuple(x) for x in db.execute('EXPLAIN QUERY PLAN '+q2)])
print('Cloud migration idempotent; historical and active records, exclusion rules and point statistics verified')
