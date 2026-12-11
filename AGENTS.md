# mistral-vibe-pi

Mistral Vibe exposed as an omp plugin and a pi package: an OpenAI-compatible loopback
server that marks traffic as Vibe (`User-Agent` + `metadata.call_source: "vibe_code"`) so
spend comes from the $300/month Vibe allowance, not the key's $30/month API budget.

Read `.agents/state.md` then `.agents/memory.md` before substantive work.

## Key paths

| path | role |
|---|---|
| `extensions/mistral-vibe-quota.ts` | entire plugin: daemon, HTTP surface, upstream proxy, `/login`, `/vibe-usage` |
| `test/plugin.test.ts` | in-process server, provider registration, normalization, quota math, credential chain |
| `test/daemon.test.ts` | spawned daemon lifecycle, port races, lock, error log |
| `site/index.html` | GitHub Pages docs |
| `.github/workflows/` | `ci.yml` (bun test), `release.yml`, `pages.yml` |

## Commands

```bash
bun test                      # full suite (96 tests)
bun extensions/mistral-vibe-quota.ts   # start daemon standalone (needs MISTRAL_VIBE_DAEMON=1)
curl -s http://127.0.0.1:8790/api/state
```

Runtime: bun, else `node >= 22 --experimental-strip-types`.

## Conventions

- Single-file extension; no build step, no dependencies beyond Node builtins.
- `bun test` is the authority (96 tests). `test.failing` is banned: it means a regression.
- Model changes touch five tables together: `WIRE_MODELS`, `REASONING_EFFORTS`,
  `MEASURED_MAX_TOKENS`, `FALLBACK_MODELS`, `providerModels()`.
- Effort levels never reach the wire un-clamped; unknown levels floor to the weakest one.
- Keep `/healthz` network-free; the host probe times out in under 1.5 s.
- `/api/state` carries key fingerprints only, never raw keys.
- Comments explain measured upstream behavior; keep them when editing.
- After a large change: append `.agents/memory.md`, rewrite `.agents/state.md`, update
  `CHANGELOG.md`.
