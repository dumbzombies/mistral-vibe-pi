# Security policy

- Report: GitHub Security Advisory → <https://github.com/dumbzombies/mistral-vibe-pi/security/advisories/new>
- Scope: the loopback server bound by `extensions/mistral-vibe-quota.ts` and the
  credential handling in `/login`.
- Model: the server binds `127.0.0.1` only, never calls home, and reads keys
  only from `~/.mistral-vibe/keys.json`, `~/.<agent>/auth.json` / agent.db, or
  the `MISTRAL_VIBE_KEY` env var. `/api/state` returns key fingerprints only.
- Cross-origin browser requests are rejected (403) — the origin allowlist
  carries only the local proxy dashboard.
