"""Regression checks for the exact production Pokémon Market D1 migration."""
import sqlite3
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

MIGRATION = Path(__file__).resolve().parents[1] / "migrations" / "0013_pokemon_market.sql"
BASE = """
CREATE TABLE pokemon_profiles(
  twitch_user_id TEXT PRIMARY KEY,login TEXT UNIQUE COLLATE NOCASE,
  avatar_mode TEXT NOT NULL DEFAULT 'pokemon',pokemon_id INTEGER NOT NULL,
  pokemon_name TEXT NOT NULL,updated_at_utc TEXT NOT NULL);
CREATE TABLE accounts(
  login TEXT PRIMARY KEY COLLATE NOCASE,twitch_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,points INTEGER NOT NULL,last_write_utc TEXT NOT NULL);
CREATE TABLE transactions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,twitch_user_id TEXT NOT NULL,
  login TEXT NOT NULL,display_name TEXT NOT NULL,delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,reason TEXT NOT NULL,source TEXT NOT NULL,
  created_at_utc TEXT NOT NULL);
"""

def iso(minutes=0):
    return ((datetime.now(timezone.utc) + timedelta(minutes=minutes))
            .isoformat(timespec="milliseconds").replace("+00:00", "Z"))

class MarketSafety(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.executescript(BASE)
        self.people = [("101","humi",94,"Gengar",200),("202","senviasty",6,"Charizard",50000)]
        for uid,login,pokemon_id,pokemon_name,balance in self.people:
            self.db.execute("INSERT INTO pokemon_profiles VALUES(?,?,'pokemon',?,?,?)",
                            (uid,login,pokemon_id,pokemon_name,iso()))
            self.db.execute("INSERT INTO accounts VALUES(?,?,?,?,?)",
                            (login,uid,login,balance,iso()))
        self.db.executescript(MIGRATION.read_text(encoding="utf-8"))

    def offer(self,price=10000,expires=5,ident="trade-1"):
        self.db.execute("""INSERT INTO pokemon_trade_offers
          (id,seller_user_id,buyer_user_id,seller_login,buyer_login,
           seller_pokemon_id,seller_pokemon_name,buyer_pokemon_id,buyer_pokemon_name,
           price,status,created_at_utc,expires_at_utc)
          VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?)""",
          (ident,"101","202","humi","senviasty",94,"Gengar",6,"Charizard",
           price,iso(),iso(expires)))
    def accept(self):
        return self.db.execute("""UPDATE pokemon_trade_offers
          SET status='accepted',responded_at_utc=?
          WHERE id='trade-1' AND buyer_user_id='202' AND status='pending'
            AND expires_at_utc>?""",(iso(),iso())).rowcount
    def snapshot(self):
        return (
          tuple(self.db.execute("SELECT login,points FROM accounts ORDER BY login")),
          tuple(self.db.execute("SELECT twitch_user_id,pokemon_id FROM pokemon_profiles ORDER BY twitch_user_id")),
          tuple(self.db.execute("SELECT status FROM pokemon_trade_offers ORDER BY id")),
          self.db.execute("SELECT count(*) FROM transactions").fetchone()[0],
          self.db.execute("SELECT count(*) FROM pokemon_trade_history").fetchone()[0]
        )

    def test_atomic_exchange_and_exactly_one_charge(self):
        self.offer()
        self.assertEqual(self.accept(),1)
        balance,pokemon,status,audit,history=self.snapshot()
        self.assertEqual(balance,(("humi",10200),("senviasty",40000)))
        self.assertEqual(pokemon,(("101",6),("202",94)))
        self.assertEqual(status,(("accepted",),))
        self.assertEqual((audit,history),(2,2))
        self.assertEqual(self.accept(),0)
        self.assertEqual(self.snapshot(),(balance,pokemon,status,audit,history))

    def test_insufficient_balance_rolls_everything_back(self):
        self.offer()
        self.db.execute("UPDATE accounts SET points=9999 WHERE twitch_user_id='202'")
        before=self.snapshot()
        with self.assertRaises(sqlite3.IntegrityError):
            self.accept()
        self.assertEqual(self.snapshot(),before)

    def test_stale_pokemon_aborts_with_no_charge(self):
        self.offer()
        self.db.execute("UPDATE pokemon_profiles SET pokemon_id=25,pokemon_name='Pikachu' WHERE twitch_user_id='101'")
        before=self.snapshot()
        with self.assertRaises(sqlite3.IntegrityError):
            self.accept()
        self.assertEqual(self.snapshot(),before)

    def test_expired_offer_never_executes(self):
        self.offer(expires=-1)
        before=self.snapshot()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE pokemon_trade_offers SET status='accepted',responded_at_utc=? WHERE id='trade-1'",
                            (iso(),))
        self.assertEqual(self.snapshot(),before)

    def test_cancelled_offer_and_double_accept_cannot_spend(self):
        self.offer()
        self.db.execute("UPDATE pokemon_trade_offers SET status='cancelled' WHERE id='trade-1'")
        before=self.snapshot()
        self.assertEqual(self.accept(),0)
        self.assertEqual(self.snapshot(),before)

    def test_legacy_duplicate_preserved_but_new_duplicate_rejected(self):
        # Existing duplicates are unchanged; no extra owner can receive the same species.
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("INSERT INTO pokemon_profiles VALUES('303','third','pokemon',94,'Gengar',?)",(iso(),))
        self.assertEqual(self.db.execute("SELECT count(*) FROM pokemon_profiles WHERE pokemon_id=94").fetchone()[0],1)

    def test_trainer_cannot_join_two_open_offers(self):
        self.offer()
        self.db.execute("INSERT INTO pokemon_profiles VALUES('303','third','pokemon',25,'Pikachu',?)",(iso(),))
        self.db.execute("INSERT INTO accounts VALUES('third','303','third',50000,?)",(iso(),))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""INSERT INTO pokemon_trade_offers
              (id,seller_user_id,buyer_user_id,seller_login,buyer_login,
               seller_pokemon_id,seller_pokemon_name,buyer_pokemon_id,buyer_pokemon_name,
               price,status,created_at_utc,expires_at_utc)
              VALUES('trade-2','303','202','third','senviasty',25,'Pikachu',
                     6,'Charizard',10000,'pending',?,?)""",(iso(),iso(5)))

class SlotMarketSafety(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript(BASE)
        for uid,login,species,name in (("101","humi",94,"Gengar"),("202","senviasty",6,"Charizard")):
            self.db.execute("INSERT INTO pokemon_profiles VALUES(?,?,'pokemon',?,?,?)",(uid,login,species,name,iso()))
            self.db.execute("INSERT INTO accounts VALUES(?,?,?,?,?)",(login,uid,login,100000,iso()))
        for name in ("0013_pokemon_market.sql","0014_pokemon_slots.sql","0015_pokemon_slot_auto_draw.sql","0021_pokemon_slot_market.sql"):
            self.db.executescript((MIGRATION.parent/name).read_text(encoding="utf-8"))
        for uid,login,species,name in (("101","humi",25,"Pikachu"),("202","senviasty",133,"Eevee")):
            self.db.execute("INSERT INTO pokemon_slot_unlocks(twitch_user_id,slot,login,event_id,price,created_at_utc,pokemon_id,pokemon_name) VALUES(?,2,?,?,30000,?,?,?)",(uid,login,"unlock-"+uid,iso(),species,name))
        self.db.execute("DELETE FROM transactions")
    def roster(self,uid):
        return dict(self.db.execute("SELECT 1,pokemon_id FROM pokemon_profiles WHERE twitch_user_id=? UNION ALL SELECT slot,pokemon_id FROM pokemon_extra_roster WHERE twitch_user_id=? ORDER BY 1",(uid,uid)))
    def balances(self):
        return tuple(self.db.execute("SELECT points FROM accounts ORDER BY login"))
    def reservations(self):
        return self.db.execute("SELECT COUNT(*) FROM pokemon_trade_reservations").fetchone()[0]
    def offer(self,s=1,price=10000,expires=5):
        a=self.roster("101")[s]
        self.db.execute("""INSERT INTO pokemon_trade_offers(id,seller_user_id,buyer_user_id,seller_login,buyer_login,seller_pokemon_id,seller_pokemon_name,buyer_pokemon_id,buyer_pokemon_name,price,created_at_utc,expires_at_utc,seller_slot,buyer_slot)
          VALUES('trade','101','202','humi','senviasty',?,?,6,'Charizard',?,?,?,?,1)""",(a,str(a),price,iso(),iso(expires),s))
    def confirm(self,b=1,price=10000):
        c=self.roster("202")[b]
        return self.db.execute("UPDATE pokemon_trade_offers SET buyer_pokemon_id=?,buyer_pokemon_name=?,buyer_slot=?,finalize_at_utc=? WHERE id='trade' AND status='pending' AND finalize_at_utc IS NULL AND expires_at_utc>? AND price=? RETURNING id",(c,str(c),b,iso(1),iso(),price)).fetchone()
    def settle(self):
        return self.db.execute("UPDATE pokemon_trade_offers SET status='accepted',responded_at_utc=? WHERE id='trade' AND status='pending' RETURNING id",(iso(),)).fetchone()
    def due(self):
        self.db.execute("UPDATE pokemon_trade_offers SET finalize_at_utc=? WHERE id='trade'",(iso(-1),))
    def test_all_slot_combinations_and_no_double_charge(self):
        for s,b in ((1,1),(1,2),(2,1),(2,2)):
            with self.subTest(s=s,b=b):
                self.db.execute("SAVEPOINT scenario")
                a=self.roster("101");c=self.roster("202")
                self.offer(s)
                self.assertEqual(self.confirm(b),("trade",))
                self.assertEqual(self.balances(),((70000,),(70000,)))
                self.assertEqual(self.reservations(),1)
                with self.assertRaisesRegex(sqlite3.IntegrityError,"not_due"):
                    self.settle()
                self.due()
                self.assertEqual(self.settle(),("trade",))
                a[s],c[b]=c[b],a[s]
                self.assertEqual(self.roster("101"),a)
                self.assertEqual(self.roster("202"),c)
                self.assertEqual(self.balances(),((80000,),(60000,)))
                self.assertEqual(self.reservations(),0)
                self.assertIsNone(self.settle())
                self.assertEqual(self.db.execute("SELECT COUNT(*) FROM transactions").fetchone()[0],2)
                self.assertEqual(self.db.execute("SELECT COUNT(*) FROM pokemon_trade_history").fetchone()[0],2)
                self.db.execute("ROLLBACK TO scenario")
                self.db.execute("RELEASE scenario")
    def test_wrong_price_and_minimum(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.offer(price=0)
        self.offer()
        self.assertIsNone(self.confirm(price=9999))
        self.assertEqual(self.reservations(),0)
        self.assertEqual(self.confirm(),("trade",))
    def test_cancel_releases_funds_without_transfer(self):
        self.offer(2)
        self.confirm(2)
        before=(self.roster("101"),self.roster("202"),self.balances())
        with self.assertRaisesRegex(sqlite3.IntegrityError,"pokemon_trade_funds_reserved"):
            self.db.execute("UPDATE accounts SET points=9999 WHERE login='senviasty'")
        self.db.execute("UPDATE pokemon_trade_offers SET status='cancelled' WHERE id='trade'")
        self.assertEqual(self.reservations(),0)
        self.assertEqual((self.roster("101"),self.roster("202"),self.balances()),before)
        self.assertIsNone(self.settle())
        self.db.execute("UPDATE accounts SET points=9999 WHERE login='senviasty'")
    def test_insufficient_funds_and_expiry(self):
        self.offer()
        self.db.execute("UPDATE accounts SET points=9999 WHERE login='senviasty'")
        with self.assertRaisesRegex(sqlite3.IntegrityError,"insufficient_funds"):
            self.confirm()
        self.assertEqual(self.reservations(),0)
        self.db.execute("UPDATE pokemon_trade_offers SET expires_at_utc=? WHERE id='trade'",(iso(-1),))
        self.assertIsNone(self.confirm())
    def test_stale_species_rolls_back_settlement(self):
        self.offer(2)
        self.confirm(2)
        self.db.execute("UPDATE pokemon_extra_roster SET pokemon_id=7 WHERE twitch_user_id='101' AND slot=2")
        self.due()
        before=(self.roster("101"),self.roster("202"),self.balances())
        with self.assertRaisesRegex(sqlite3.IntegrityError,"seller_changed"):
            self.settle()
        self.assertEqual((self.roster("101"),self.roster("202"),self.balances()),before)
        self.assertEqual(self.reservations(),1)

class MultiWordPokemonCommands(unittest.TestCase):
    def test_all_three_commands_use_full_species_name(self):
        source=(MIGRATION.parent.parent/"src/index.ts").read_text(encoding="utf-8")
        sell=source.split('if(key==="pokesell"){',1)[1].split('if(key==="pokeaccept"){',1)[0]
        accept=source.split('if(key==="pokeaccept"){',1)[1].split("// Completed trades",1)[0]
        roll=source.split('if (key === "pokeroll") {',1)[1].split('if (key === "watchtime")',1)[0]
        self.assertIn('parts.slice(2,-1).join(" ")',sell)
        self.assertIn('findTradePokemon(sp.owned,pokemonName)',sell)
        self.assertIn('parts.slice(1,-1).join(" ")',accept)
        self.assertIn('findTradePokemon(places.owned,pokemonName)',accept)
        for block in (sell,accept):
            self.assertIn('parsePrice(parts[parts.length-1])',block)
        self.assertIn("parts.slice(1).join(' ').trim()",roll)
        self.assertIn('findTradePokemon(places.owned,target)',roll)
        self.assertNotIn('parts.length>2',roll)
    def test_species_lookup_variants(self):
        import subprocess
        source=(MIGRATION.parent.parent/"src/index.ts").read_text(encoding="utf-8")
        helper=source.split("function findTradePokemon(",1)[1].split("async function armPokemonMarketClock",1)[0]
        helper="function findTradePokemon("+helper
        helper=helper.replace("places:PokemonPlace[],token:string","places,token").replace("value:string","value")
        script=helper+"""
const assert = require('node:assert/strict');
const roster=[{slot:2,id:782,name:'Jangmo O'},{slot:3,id:866,name:'Mr Rime'}];
for(const name of ['Jangmo O','jangmo-o','JANGMO O','jangmoo','#782']) assert.equal(findTradePokemon(roster,name).slot,2);
assert.equal(findTradePokemon(roster,'mr rime').slot,3);
assert.equal(findTradePokemon(roster,'jangmo'),undefined);
"""
        subprocess.run(["node","-e",script],check=True)

if __name__ == "__main__":
    unittest.main()
