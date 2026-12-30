# 3.3.180 — resource impact before deployment

- Current incident: the free D1 daily read allowance (5,000,000) was exhausted. A software deployment cannot replenish that provider quota. Do not delete data or activate duplicate local accrual.
- Heavy public/viewer/point-history cache rebuild: from one per 15 min live / 60 min offline to one per 30 min live / 120 min offline. Under continuous demand a single heavy report drops from at most 96 to 48 scheduled refresh opportunities per full live day, or 24 to 12 offline; month or stream state transitions and failures may add refreshes. The actual row savings depend on table and query size; no live usage measurement is available while quota is blocked.
- Chat message ID counting/qualification, EXP, points, watchtime and ordinary balance refresh remain unchanged. Raw chat log invocation is removed; the prior minimal profile already short-circuited it without database reads/writes. No new recurring D1 reads or writes are introduced.
- Deployment health verifies the expected current source revision and retries propagation only up to eight times (one indexed physical read per health attempt; no D1 writes). Deployment is not health: explicit quota exhaustion is degraded, never HEALTHY.
- Desktop Events list is local: zero new Cloud/Twitch/Discord API or D1 operations. One normal Windows build.
- Verification after reset: check actual /health, status and usage telemetry for VIEWER ANALYTICS / POINTS HISTORY STATS / PUBLIC STATS. Compare account-wide daily usage and forecast with 75% target; do not mark SAFE until measured. 
