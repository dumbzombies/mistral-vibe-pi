# State

## Goal

Maintain `mistral-vibe-pi` at **2.0.0**: Mistral Vibe as an omp plugin and pi package,
running fully in-process (no daemon), conforming to the `llm-gateway-standard` skill.

## Status (2026-12-18)

- `bun test`: **91 pass, 0 fail** (3 files, 494 expect calls).
- v2.0.0 rewrite complete: daemon architecture fully removed, in-process ephemeral
  `127.0.0.1:0` bind in its place.
- Smoke verified:
  - `getOrBindServer()` → ephemeral port (e.g. 37023), singleton
  - `/healthz` → `{ok:true, service:"mistral-vibe-omp", version:"2.0.0", port:<real>}`
  - `/v1/models` → 63 rows from live Mistral catalog (or fallbacks without a key)
  - `/api/state` → `mode: "in-process"`, `version: "2.0.0"`
  - Two independent `bindServer(0)` calls → distinct ports, each reporting its own
- `package.json`, README, CHANGELOG, `site/index.html`, `extensions/package-meta.json`
  all updated to 2.0.0.
- New `extensions/package-meta.json` with `piExtensions` for pi publishing.

## Blockers

None.

## Next actions

- Commit all changes: `extensions/mistral-vibe-quota.ts` (1961 lines, was 2311),
  `extensions/package-meta.json` (new), `package.json`, `test/daemon.test.ts`,
  `test/plugin.test.ts`, `test/bughunt.test.ts`, `CHANGELOG.md`, `README.md`,
  `site/index.html`, `AGENTS.md`, `.agents/`.
- Optional follow-ups (not started, not promised):
  - `retryAfter` still hardcoded `"60"`; standard wants upstream `Retry-After` honoured.
  - Cooldowns have no ±10 % jitter.
  - `bughunt-child.ts` has no scenario for `/v1/models` schema; tests live in `plugin.test.ts`.
  - Hostinger host still runs `mistral-vibe-pi@1.2.0` (see memory 2026-12-07). After
    release: `omp plugin install github:dumbzombies/mistral-vibe-pi`.
  - `MISTRAL_VIBE_PORT` is now a no-op; could be repurposed to suggest a preferred
    ephemeral port (cosmetic, not needed).
