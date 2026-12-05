-- Slot-aware paid market: reserve, cancel or settle atomically.
ALTER TABLE pokemon_trade_offers ADD COLUMN seller_slot INTEGER NOT NULL DEFAULT 1 CHECK(seller_slot BETWEEN 1 AND 5);
ALTER TABLE pokemon_trade_offers ADD COLUMN buyer_slot INTEGER NOT NULL DEFAULT 1 CHECK(buyer_slot BETWEEN 1 AND 5);
ALTER TABLE pokemon_trade_offers ADD COLUMN finalize_at_utc TEXT;
CREATE TABLE pokemon_trade_reservations (offer_id TEXT PRIMARY KEY, buyer_user_id TEXT NOT NULL, buyer_login TEXT NOT NULL COLLATE NOCASE, amount INTEGER NOT NULL CHECK(amount>=10000));
CREATE INDEX idx_trade_due ON pokemon_trade_offers(status,finalize_at_utc);
CREATE INDEX idx_trade_reserved_buyer ON pokemon_trade_reservations(buyer_user_id,buyer_login);
CREATE TRIGGER pokemon_trade_reserve_guard BEFORE UPDATE OF points ON accounts
WHEN NEW.points<OLD.points AND NEW.points<COALESCE((SELECT SUM(amount) FROM pokemon_trade_reservations WHERE buyer_user_id=OLD.twitch_user_id AND buyer_login=OLD.login),0)
BEGIN SELECT RAISE(ABORT,'pokemon_trade_funds_reserved'); END;
CREATE TRIGGER pokemon_trade_reserve BEFORE UPDATE OF finalize_at_utc ON pokemon_trade_offers
WHEN NEW.finalize_at_utc IS NOT NULL AND OLD.finalize_at_utc IS NULL
BEGIN
  SELECT RAISE(ABORT,'not_pending') WHERE OLD.status<>'pending' OR NEW.status<>'pending';
  SELECT RAISE(ABORT,'expired') WHERE OLD.expires_at_utc<=strftime('%Y-%m-%dT%H:%M:%fZ','now');
  SELECT RAISE(ABORT,'seller_changed') WHERE NOT EXISTS(SELECT 1 FROM pokemon_profiles p WHERE p.twitch_user_id=NEW.seller_user_id AND p.login=NEW.seller_login AND ((NEW.seller_slot=1 AND p.pokemon_id=NEW.seller_pokemon_id) OR (NEW.seller_slot>1 AND EXISTS(SELECT 1 FROM pokemon_extra_roster r WHERE r.twitch_user_id=p.twitch_user_id AND r.slot=NEW.seller_slot AND r.pokemon_id=NEW.seller_pokemon_id))));
  SELECT RAISE(ABORT,'buyer_changed') WHERE NOT EXISTS(SELECT 1 FROM pokemon_profiles p WHERE p.twitch_user_id=NEW.buyer_user_id AND p.login=NEW.buyer_login AND ((NEW.buyer_slot=1 AND p.pokemon_id=NEW.buyer_pokemon_id) OR (NEW.buyer_slot>1 AND EXISTS(SELECT 1 FROM pokemon_extra_roster r WHERE r.twitch_user_id=p.twitch_user_id AND r.slot=NEW.buyer_slot AND r.pokemon_id=NEW.buyer_pokemon_id))));
  SELECT RAISE(ABORT,'insufficient_funds') WHERE NOT EXISTS(SELECT 1 FROM accounts WHERE twitch_user_id=NEW.buyer_user_id AND login=NEW.buyer_login AND points>=NEW.price);
  INSERT INTO pokemon_trade_reservations VALUES(NEW.id,NEW.buyer_user_id,NEW.buyer_login,NEW.price);
END;
CREATE TRIGGER pokemon_trade_release AFTER UPDATE OF status ON pokemon_trade_offers
WHEN NEW.status IN ('cancelled','declined','expired')
BEGIN DELETE FROM pokemon_trade_reservations WHERE offer_id=NEW.id; END;
DROP TRIGGER IF EXISTS pokemon_trade_atomic_accept;
CREATE TRIGGER IF NOT EXISTS pokemon_trade_atomic_accept
BEFORE UPDATE OF status ON pokemon_trade_offers WHEN NEW.status='accepted'
BEGIN
  SELECT RAISE(ABORT,'not_pending') WHERE OLD.status<>'pending';
  SELECT RAISE(ABORT,'not_due') WHERE OLD.finalize_at_utc IS NULL OR OLD.finalize_at_utc>strftime('%Y-%m-%dT%H:%M:%fZ','now');
  SELECT RAISE(ABORT,'missing_reservation') WHERE NOT EXISTS(SELECT 1 FROM pokemon_trade_reservations WHERE offer_id=NEW.id AND buyer_user_id=NEW.buyer_user_id AND amount=NEW.price);
  DELETE FROM pokemon_trade_reservations WHERE offer_id=NEW.id;
  SELECT RAISE(ABORT,'seller_changed') WHERE NOT EXISTS(SELECT 1 FROM pokemon_profiles p WHERE p.twitch_user_id=NEW.seller_user_id AND p.login=NEW.seller_login AND ((NEW.seller_slot=1 AND p.pokemon_id=NEW.seller_pokemon_id) OR (NEW.seller_slot>1 AND EXISTS(SELECT 1 FROM pokemon_extra_roster r WHERE r.twitch_user_id=p.twitch_user_id AND r.slot=NEW.seller_slot AND r.pokemon_id=NEW.seller_pokemon_id))));
  SELECT RAISE(ABORT,'buyer_changed') WHERE NOT EXISTS(SELECT 1 FROM pokemon_profiles p WHERE p.twitch_user_id=NEW.buyer_user_id AND p.login=NEW.buyer_login AND ((NEW.buyer_slot=1 AND p.pokemon_id=NEW.buyer_pokemon_id) OR (NEW.buyer_slot>1 AND EXISTS(SELECT 1 FROM pokemon_extra_roster r WHERE r.twitch_user_id=p.twitch_user_id AND r.slot=NEW.buyer_slot AND r.pokemon_id=NEW.buyer_pokemon_id))));
  UPDATE accounts SET points=points-NEW.price,last_write_utc=NEW.responded_at_utc
    WHERE twitch_user_id=NEW.buyer_user_id AND login=NEW.buyer_login AND points>=NEW.price;
  SELECT RAISE(ABORT,'insufficient_funds') WHERE changes()<>1;

  UPDATE accounts SET points=points+NEW.price,last_write_utc=NEW.responded_at_utc
    WHERE twitch_user_id=NEW.seller_user_id AND login=NEW.seller_login;
  SELECT RAISE(ABORT,'seller_account_missing') WHERE changes()<>1;

  DELETE FROM pokemon_extra_roster WHERE NEW.seller_slot>1 AND twitch_user_id=NEW.seller_user_id AND slot=NEW.seller_slot AND pokemon_id=NEW.seller_pokemon_id;
  SELECT RAISE(ABORT,'seller_pokemon_changed') WHERE NEW.seller_slot>1 AND changes()<>1;
  DELETE FROM pokemon_extra_roster WHERE NEW.buyer_slot>1 AND twitch_user_id=NEW.buyer_user_id AND slot=NEW.buyer_slot AND pokemon_id=NEW.buyer_pokemon_id;
  SELECT RAISE(ABORT,'buyer_pokemon_changed') WHERE NEW.buyer_slot>1 AND changes()<>1;
  UPDATE pokemon_profiles SET pokemon_id=NEW.buyer_pokemon_id,pokemon_name=NEW.buyer_pokemon_name,avatar_mode='pokemon',updated_at_utc=NEW.responded_at_utc
    WHERE NEW.seller_slot=1 AND twitch_user_id=NEW.seller_user_id AND pokemon_id=NEW.seller_pokemon_id;
  SELECT RAISE(ABORT,'seller_pokemon_changed') WHERE NEW.seller_slot=1 AND changes()<>1;
  UPDATE pokemon_profiles SET pokemon_id=NEW.seller_pokemon_id,pokemon_name=NEW.seller_pokemon_name,avatar_mode='pokemon',updated_at_utc=NEW.responded_at_utc
    WHERE NEW.buyer_slot=1 AND twitch_user_id=NEW.buyer_user_id AND pokemon_id=NEW.buyer_pokemon_id;
  SELECT RAISE(ABORT,'buyer_pokemon_changed') WHERE NEW.buyer_slot=1 AND changes()<>1;
  INSERT INTO pokemon_extra_roster(twitch_user_id,slot,pokemon_id,pokemon_name,updated_at_utc)
    SELECT NEW.seller_user_id,NEW.seller_slot,NEW.buyer_pokemon_id,NEW.buyer_pokemon_name,NEW.responded_at_utc WHERE NEW.seller_slot>1;
  SELECT RAISE(ABORT,'seller_pokemon_changed') WHERE NEW.seller_slot>1 AND changes()<>1;
  INSERT INTO pokemon_extra_roster(twitch_user_id,slot,pokemon_id,pokemon_name,updated_at_utc)
    SELECT NEW.buyer_user_id,NEW.buyer_slot,NEW.seller_pokemon_id,NEW.seller_pokemon_name,NEW.responded_at_utc WHERE NEW.buyer_slot>1;
  SELECT RAISE(ABORT,'buyer_pokemon_changed') WHERE NEW.buyer_slot>1 AND changes()<>1;
  INSERT INTO transactions(twitch_user_id,login,display_name,delta,balance_after,reason,source,created_at_utc)
    SELECT twitch_user_id,login,display_name,-NEW.price,points,
      'Pokemon Market: zakup '||NEW.seller_pokemon_name||' #'||NEW.id,'pokemon-trade',NEW.responded_at_utc
    FROM accounts WHERE twitch_user_id=NEW.buyer_user_id AND login=NEW.buyer_login;
  INSERT INTO transactions(twitch_user_id,login,display_name,delta,balance_after,reason,source,created_at_utc)
    SELECT twitch_user_id,login,display_name,NEW.price,points,
      'Pokemon Market: sprzedaz '||NEW.seller_pokemon_name||' #'||NEW.id,'pokemon-trade',NEW.responded_at_utc
    FROM accounts WHERE twitch_user_id=NEW.seller_user_id AND login=NEW.seller_login;

  INSERT INTO pokemon_trade_history(offer_id,twitch_user_id,pokemon_id,pokemon_name,created_at_utc)
    VALUES(NEW.id,NEW.seller_user_id,NEW.buyer_pokemon_id,NEW.buyer_pokemon_name,NEW.responded_at_utc);
  INSERT INTO pokemon_trade_history(offer_id,twitch_user_id,pokemon_id,pokemon_name,created_at_utc)
    VALUES(NEW.id,NEW.buyer_user_id,NEW.seller_pokemon_id,NEW.seller_pokemon_name,NEW.responded_at_utc);
END;


DROP TRIGGER IF EXISTS pokemon_trade_offer_guard;
CREATE TRIGGER IF NOT EXISTS pokemon_trade_offer_guard
BEFORE INSERT ON pokemon_trade_offers WHEN NEW.status='pending'
BEGIN
  SELECT RAISE(ABORT,'participant_busy') WHERE EXISTS (
    SELECT 1 FROM pokemon_trade_offers p WHERE p.status='pending'
      AND (p.finalize_at_utc IS NOT NULL OR p.expires_at_utc>NEW.created_at_utc)
      AND (p.seller_user_id IN (NEW.seller_user_id,NEW.buyer_user_id)
      OR p.buyer_user_id IN (NEW.seller_user_id,NEW.buyer_user_id))
  );
END;

DROP TRIGGER IF EXISTS pokemon_slot_unlock_atomic;
CREATE TRIGGER IF NOT EXISTS pokemon_slot_unlock_atomic BEFORE INSERT ON pokemon_slot_unlocks
BEGIN
  SELECT RAISE(ABORT,'invalid_slot') WHERE NEW.price <> CASE NEW.slot WHEN 2 THEN 30000 WHEN 3 THEN 120000 WHEN 4 THEN 250000 WHEN 5 THEN 400000 END;
  SELECT RAISE(ABORT,'first_pokemon_missing') WHERE NOT EXISTS(
    SELECT 1 FROM pokemon_profiles p WHERE p.twitch_user_id=NEW.twitch_user_id AND p.login=NEW.login);
  SELECT RAISE(ABORT,'previous_slot_locked') WHERE NEW.slot>2 AND NOT EXISTS(
    SELECT 1 FROM pokemon_slot_unlocks WHERE twitch_user_id=NEW.twitch_user_id AND slot=NEW.slot-1);
  SELECT RAISE(ABORT,'trade_pending') WHERE EXISTS(
    SELECT 1 FROM pokemon_trade_offers t WHERE t.status='pending' AND (t.finalize_at_utc IS NOT NULL OR t.expires_at_utc>NEW.created_at_utc)
      AND (t.seller_user_id=NEW.twitch_user_id OR t.buyer_user_id=NEW.twitch_user_id));
  UPDATE accounts SET points=points-NEW.price,last_write_utc=NEW.created_at_utc
    WHERE twitch_user_id=NEW.twitch_user_id AND login=NEW.login AND points>=NEW.price;
  SELECT RAISE(ABORT,'insufficient_funds') WHERE changes()<>1;
  INSERT INTO transactions(twitch_user_id,login,display_name,delta,balance_after,reason,source,created_at_utc)
    SELECT twitch_user_id,login,display_name,-NEW.price,points,'Pokemon slot '||NEW.slot,
      'pokemon-slot',NEW.created_at_utc FROM accounts
    WHERE twitch_user_id=NEW.twitch_user_id AND login=NEW.login;
END;

DROP TRIGGER IF EXISTS pokemon_slot_roll_atomic;
CREATE TRIGGER IF NOT EXISTS pokemon_slot_roll_atomic BEFORE INSERT ON pokemon_slot_rolls
BEGIN
  SELECT RAISE(ABORT,'not_unlocked') WHERE NOT EXISTS(
    SELECT 1 FROM pokemon_slot_unlocks u WHERE u.twitch_user_id=NEW.twitch_user_id AND u.slot=NEW.slot AND u.login=NEW.login);
  SELECT RAISE(ABORT,'species_taken') WHERE EXISTS(
    SELECT 1 FROM pokemon_profiles p WHERE p.pokemon_id=NEW.pokemon_id)
    OR EXISTS(SELECT 1 FROM pokemon_extra_roster r WHERE r.pokemon_id=NEW.pokemon_id);
  SELECT RAISE(ABORT,'trade_pending') WHERE EXISTS(
    SELECT 1 FROM pokemon_trade_offers t WHERE t.status='pending' AND (t.finalize_at_utc IS NOT NULL OR t.expires_at_utc>NEW.created_at_utc)
      AND (t.seller_user_id=NEW.twitch_user_id OR t.buyer_user_id=NEW.twitch_user_id));
  UPDATE accounts SET points=points-NEW.price,last_write_utc=NEW.created_at_utc
    WHERE twitch_user_id=NEW.twitch_user_id AND login=NEW.login AND points>=NEW.price;
  SELECT RAISE(ABORT,'insufficient_funds') WHERE changes()<>1;
  INSERT INTO transactions(twitch_user_id,login,display_name,delta,balance_after,reason,source,created_at_utc)
    SELECT twitch_user_id,login,display_name,-NEW.price,points,'pokeroll '||NEW.pokemon_name||' slot '||NEW.slot,
      'pokemon',NEW.created_at_utc FROM accounts
    WHERE twitch_user_id=NEW.twitch_user_id AND login=NEW.login;
  INSERT INTO pokemon_extra_roster(twitch_user_id,slot,pokemon_id,pokemon_name,updated_at_utc)
    VALUES(NEW.twitch_user_id,NEW.slot,NEW.pokemon_id,NEW.pokemon_name,NEW.created_at_utc)
    ON CONFLICT(twitch_user_id,slot) DO UPDATE SET
      pokemon_id=excluded.pokemon_id,pokemon_name=excluded.pokemon_name,updated_at_utc=excluded.updated_at_utc;
END;
