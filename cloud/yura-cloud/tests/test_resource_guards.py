"""Resource optimizations must preserve qualification and fast recovery."""
from pathlib import Path
import sqlite3
src=(Path(__file__).resolve().parents[1]/"src/index.ts").read_text()
assert "offset+=90" in src and "chunk.map" in src
assert src.count("qualificationFromBatch(env,qualificationRows")==2
assert 'if(!healthy||!Number.isFinite(age)||age>=15*60000)' in src
assert 'await samplePresence(env, scheduledAt.getUTCMinutes() % PRESENCE_INTERVAL_MINUTES === 0)' in src
assert "if(vipSyncAt.getUTCMinutes()%15===0)" in src
db=sqlite3.connect(":memory:")
db.execute("CREATE TABLE viewer_chat_qualification(login TEXT PRIMARY KEY COLLATE NOCASE,messages INT,qualified_at TEXT)")
db.executemany("INSERT INTO viewer_chat_qualification VALUES(?,?,?)",[("Regular",5,"2026-12-01T12:00:00Z"),("lurker",4,""),("veteran",5,"")])
names=["regular","lurker","veteran","missing"]+["absent"+str(i) for i in range(200)]
rows=[]
for i in range(0,len(names),90):
    part=names[i:i+90]
    rows.extend(db.execute("SELECT login,qualified_at FROM viewer_chat_qualification WHERE messages>=5 AND login IN ("+",".join("?" for _ in part)+")",part))
assert dict((login.lower(),at) for login,at in rows)=={"regular":"2026-12-01T12:00:00Z","veteran":""}
print("Resource guard checks passed")
