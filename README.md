# openclaw-router

**OpenClaw Router v2** — deterministic task dispatcher. Zero LLM calls.

## Architecture

Polls the Control Plane every 15s for eligible tasks, selects the correct worker from the registry, spawns it as an ephemeral child process, and enforces timeout/retry logic. All execution truth lives in the Control Plane.

## Rules

- No LLM calls. No personality. No strategy.
- Fail closed on missing registry config.
- Workers are ephemeral (exit on completion).
- Router never mutates CP state directly — only logs events and posts `/result` on worker failure.

## HTTP API

| Endpoint | Method | Description |
|---|---|---|
| `/health` | GET | Router status + active workers |
| `/active` | GET | Active spawned workers |
| `/force-dispatch` | POST | Dispatch a single task immediately (testing) |
| `/pause` | POST | Pause poll loop |
| `/resume` | POST | Resume poll loop |

## Workers

- `workers/build-worker.js` — bridges Router env to Builder v2 `/run-task`, polls CP until settled

## Config (.env)

```
ROUTER_PORT=3220
CP_URL=http://localhost:3210
POLL_INTERVAL=15000
MAX_CONCURRENT=3
BUILDER_URL=http://localhost:3201
BUILDER_SECRET=builder-internal-secret-2026
```
