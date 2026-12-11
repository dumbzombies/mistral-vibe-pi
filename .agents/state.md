# State

## Goal

Maintain `mistral-vibe-pi` at **1.3.0**: Mistral Vibe as an omp plugin and pi package,
sharing one loopback daemon per user, now conforming to the `llm-gateway-standard` skill
(models contract, pool precedence, degrade-never-fail, host isolation).

## Status (2026-12-11)

- `bun test`: **96 pass, 0 fail** (was 87; the 9 bug-hunt pins became ordinary tests).
- The nine confirmed defects from the 2026-12-07 bug hunt are all fixed. Nothing in
  `test/bughunt.test.ts` is `test.failing` any more — that marker now means a regression.
- Verified by smoke against a real daemon (`MISTRAL_VIBE_DAEMON=1`) plus a stub upstream:
  - `/healthz` → `{ok, service, version: "1.3.0", …}`
  - `/v1/models` → 9 rows, full schema, one row per model
  - `/v1/models/{id}` → 200, alias resolves, unknown → 404 `model_not_found`
  - `/api/state` → `version`, `keys.list` with fingerprints + `cooldown_s`
  - foreign `Host` → 403; `localhost` → 200
  - `max_tokens: 999999` → `262144`; `100` → `100`; display name → `mistral-large-4-0`
- `package.json`, README, CHANGELOG, and `site/index.html` are all at 1.3.0.

## Blockers

None.

## Next actions

- Commit the work: `extensions/`, `test/`, README, CHANGELOG, `site/`, `package.json`,
  `.agents/`. Everything is untracked-or-modified and no commit was requested yet, so
  nothing has been staged.
- Optional follow-ups (not started, not promised):
  - `retryAfter` is hardcoded `"60"`; the standard wants the upstream `Retry-After`
    honoured when larger.
  - Cooldowns have no ±10 % jitter, and the pool has no sticky `task_id → key` map.
  - `bughunt-child.ts` has no scenario for the `/v1/models` schema; the new tests live in
    `plugin.test.ts` instead.
- Hostinger host still runs `mistral-vibe-pi@1.2.0` (see memory, 2026-12-07). After the
  release it can be upgraded with `omp plugin install github:dumbzombies/mistral-vibe-pi`;
  the 1.3.0 build id will replace the old daemon automatically.
