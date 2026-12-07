-- New prices apply only to future slot purchases. Preserve ownership and historical charges.
DROP TRIGGER IF EXISTS pokemon_slot_unlock_atomic;
CREATE TRIGGER IF NOT EXISTS pokemon_slot_unlock_atomic BEFORE INSERT ON pokemon_slot_unlocks
BEGIN
  SELECT RAISE(ABORT,'invalid_slot') WHERE NEW.price <> CASE NEW.slot WHEN 2 THEN 30000 WHEN 3 THEN 100000 WHEN 4 THEN 150000 WHEN 5 THEN 200000 END;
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

