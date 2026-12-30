# YURA development rule: resource budget before every change

Before implementing or releasing **any** change, assess its resource impact. For UI-only or local-only changes, explicitly record zero new remote requests and D1 operations if verified by inspection.

For remote changes, record:
- Offline and live request frequency, fan-out, worst-case retries, and peak and typical daily volumes. Include Workers, D1 rows read/written (including indexes), Twitch/Discord/GitHub requests and build minutes where relevant.
- Query plans and bounded/indexed work; test representative volumes locally, never load-test production. Use measured D1 result metadata / Usage Monitoring to validate estimates.
- Current account-wide limits, remaining budget, 24-hour forecast, and a pre-stream check. Unknown or incomplete metrics are not SAFE. Target below 75% of each applicable free quota even at expected peak.
- If the projected total exceeds the target or cannot be bounded, optimize first or obtain the owner's approval before deploying; don't enable unnecessary polling or history just to show a UI.
- Preserve EXP, points, watchtime and count-only message qualification; no deletion/recreation of production balances, no unsafe dual accrual, and no paid upgrade without approval.
- After deployment, verify real health and the usage delta. Explicitly report uncertainty, degraded/quota-blocked service and next steps; never call an exhausted database healthy.

This repository contains the production Cloud code. Desktop's bundled Cloud copy is legacy.
