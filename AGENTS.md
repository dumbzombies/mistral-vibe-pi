# mistral-vibe-pi

Mistral Vibe exposed as an omp plugin and a pi package: an OpenAI-compatible loopback
server that marks traffic as Vibe (`User-Agent` + `metadata.call_source: "vibe_code"`) so
spend comes from the $300/month Vibe allowance, not the key's $30/month API budget.

Read `.agents/state.md` then `.agents/memory.md` before substantive work.

## Key paths

| path | role |
|---|---|
| `extensions/mistral-vibe-quota.ts` | entire plugin: in-process HTTP server, upstream proxy, `/login`, `/vibe-usage` |
| `test/plugin.test.ts` | in-process server, provider registration, normalization, quota math, credential chain |
| `test/daemon.test.ts` | in-process bind on `127.0.0.1:0`, route answers, two servers not conflicting |
| `site/index.html` | GitHub Pages docs |
| `.github/workflows/` | `ci.yml` (bun test), `release.yml`, `pages.yml` |

## Commands

```bash
bun test                      # full suite
# the server binds in-process on an OS-picked port; read it from /healthz
```

Runtime: bun, else `node >= 22 --experimental-strip-types`.

## Conventions

- Single-file extension; no build step, no dependencies beyond Node builtins.
- `bun test` is the authority. `test.failing` is banned: it means a regression.
- Model changes touch five tables together: `WIRE_MODELS`, `REASONING_EFFORTS`,
  `MEASURED_MAX_TOKENS`, `FALLBACK_MODELS`, `providerModels()`.
- Effort levels never reach the wire un-clamped; unknown levels floor to the weakest one.
- Keep `/healthz` network-free.
- `/api/state` carries key fingerprints only, never raw keys.
- Comments explain measured upstream behavior; keep them when editing.
- After a large change: append `.agents/memory.md`, rewrite `.agents/state.md`, update
  `CHANGELOG.md`.
