"""Regression guard for independently handled production failures."""
from pathlib import Path
src=(Path(__file__).resolve().parents[1]/"src/index.ts").read_text()
assert 'sent?.is_sent!==true' in src
assert 'await rememberRuntimeError(env,"chat_send_last_error",e)' in src
sched=src[src.index("  async scheduled(_controller: ScheduledController"):]
assert sched.index("await samplePresence(")<sched.index("await ensureEventSub(")
assert sched.index("await samplePresence(")<sched.index("await warnYuraRaffleIfDue(")
assert sched.count("await samplePresence(")==1
assert "PRESENCE_INTERVAL_MINUTES === 0" in sched
assert 'rememberRuntimeError(env,"presence_last_error",e)' in sched
event=src[src.index('if (kind === "notification" && payload?.subscription?.type === "channel.chat.message")'):]
assert 'try{await setMeta(env, "eventsub_last_chat_utc"' in event
assert 'try{await handleChatMessage' in event
assert 'rememberRuntimeError(env,"chat_command_last_error",e)' in event
print("Runtime recovery source checks passed")
