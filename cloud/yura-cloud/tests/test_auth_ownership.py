from pathlib import Path
src=(Path(__file__).resolve().parents[1]/"src/index.ts").read_text()
assert 'clientId===DESKTOP_PUBLIC_OAUTH_CLIENT_ID' in src
assert '(await getMetaValue(env,"oauth_broadcaster_owner"))!=="cloud"' in src
assert 'if(body?.broadcaster) return json' in src
assert 'if(await getMetaValue(env,rejectedKey)===fingerprint)' in src
assert 'if(invalid) await setMeta(env,rejectedKey,fingerprint)' in src
assert 'return json({ok:true,dedicated,rejected,expires_at_utc:' in src
print("Cloud OAuth ownership and rejection guards passed")
