# Memory

## 2026-12-11 — 1.3.0 gateway-standard cutover

The nine defects pinned by `test/bughunt.test.ts` are fixed and their `test.failing`
pins converted to ordinary `test(...)` cases (same file, same scenarios in
`bughunt-child.ts`). `test.failing` must not come back — it now means "a regression
slipped in".

### Contracts changed (wire-visible, bump `BUILD`)

- `/v1/models` rows carry the full negotiation schema: `name`/`display_name` (from
  `MODEL_NAMES`, which is also the routable display name), `description` (from
  `MODEL_DESCRIPTIONS`, falling back to `` `${name} via Mistral Vibe` ``),
  `created: MODEL_EPOCH`,
  `context_length`, `max_completion_tokens` (+ legacy `max_output_tokens` mirror),
  `top_provider`, `architecture`, `capabilities.{tools,vision,reasoning,streaming,json_mode,function_calling,parallel_tool_calls}`,
  sorted `supported_parameters`, and `pricing: null` + `pricing_known: false` +
  `pricing_source: "unknown"` + `per_request_limits: null`. A Vibe subscription bills an
  allowance, not tokens, so there is no per-token rate: a hard-coded `"0"` would be read
  as "free" by every price-sorting picker. `test/plugin.test.ts` pins this row shape.
- `GET /v1/models/{id}` → row, or 404 `{error:{code:"model_not_found"}}`. Only listed ids
  answer; wire ids/display names resolve but return the listed row.
- `catalogEntry()` derives every field; `parameterList()` builds `supported_parameters`
  from capabilities. Unknown models clamp to `DEFAULT_MAX_TOKENS` (8192).
- Dedupe is by `canonicalModelId()` (lowercase, strip provider prefix, `-latest`,
  trailing `-YYYYMMDD`, fold `.`/`_`). `routing` maps listed id + wire id + display name,
  case-insensitively; rebuilt by `buildRouting()`.
- `max_tokens` is clamped inside `normalizeBody()` **after** resolving `model` through
  `routing` and **before** everything else, so display names clamp against the right
  ceiling and both stream/non-stream share one rule. Never clamps upward.

### Defects fixed

1. Stream retry after visible text: `retryable` now requires `payload === 0`, so a
   truncated tool call with a streamed preamble reports instead of replaying.
2. `keys.list` (and `/vibe-usage` count + no-key line) use `configuredKeys()`, so a
   cooling key stays visible with `cooldown_s > 0`. The budget-unavailable branch prints
   the key line too — budget readability and key presence are independent facts.
3. One `disconnect` controller per request: `res.once("close", …)` aborts it,
   `upstreamChat` races it via `AbortSignal.any`, and the stream path reuses it
   (`const abort = disconnect`). A client hang-up is not a key fault and is not retried.
4. `LOOPBACK_HOSTS` (Record, not Set) gates every route before Origin checks.
5. `nextKey()` returns the request token when it is in the pool; only the stored pool
   round-robins, so background reads cannot displace a `/login` key.
6. `millis()` rejects NaN/non-positive `MV_STREAM_IDLE_MS`; `setTimeout(fn, NaN)` fires
   at 1 ms and was aborting healthy streams.
7. `/healthz` reports `version: BUILD`; `classify()` returns ours/foreign/stale/silent and
   `ensureDaemon()` SIGTERMs and drops the state file for a stale build.
8. The module-scope daemon branch is gated on `isEntryPoint()` (argv[1] resolves to this
   file) in addition to `isBareRuntime()`, so a host that inherited `DAEMON=1` registers
   its provider instead of exiting.
9. `const [index, args] = broken` destructured an object as an array: the truncated
   tool-call message said `undefined`. Now reads `broken.index` / `broken.args`.
   (Regression on ourselves: caught by tsc, not by tests — the message text was asserted
   nowhere.)

### Gotchas

- `bun test` is the authority (96 tests). There is no `tsconfig.json`; a bare
  `tsc --noEmit` on the file needs `--lib esnext,dom --types node` and still reports
  `readBody`'s `for await (const chunk of req)` because @types/node's `IncomingMessage`
  async iterator is only under `dom.asynciterable`/node's own lib. Pre-existing, bun runs it.
- Smoke procedure that works: `MISTRAL_VIBE_DAEMON=1 … bun extensions/…ts` for the
  daemon, then `curl /healthz`, `/v1/models`, `/v1/models/{id}`, `/api/state`, and a
  stub upstream on another port to assert the clamped `max_tokens` and resolved wire id.
  `MISTRAL_VIBE_NO_DAEMON=1 bun <file>` no longer serves anything: the entry-point gate
  means only `default()` binds in-process.
- `pkill -f mv-<dir>` plus killing the recorded port is the cleanup; stray daemons keep
  holding 889x and make the next smoke look broken.

## 2026-12-07 — Tech stack and layout

- Single-file plugin: `extensions/mistral-vibe-quota.ts` (~1963 lines). Bun for tests
  (`bun test`), Node >= 22 or bun to run the daemon. `type: module`.
- Manifest exposes the same file to both hosts: `omp.extensions` and `pi.extensions` in
  `package.json`; shipped via `files: ["extensions"]`.
- Tests: `test/plugin.test.ts` (in-process server, provider registration, normalization,
  quota math, `/login` credential chain) and `test/daemon.test.ts` (spawned-daemon
  lifecycle, port races, lock, error log).
- `site/index.html` = GitHub Pages docs; `.github/workflows/{ci,release,pages}.yml`.

## 2026-12-07 — Architecture of the extension

- One loopback HTTP server per user, binds `MISTRAL_VIBE_PORT` (8790) upward over
  `PORT_ATTEMPTS` (10). Daemon child spawned with `MISTRAL_VIBE_DAEMON=1`, detached,
  logs to `~/.mistral-vibe/omp-server.log`.
- State file `~/.mistral-vibe/omp-server.json` = `{service, port, pid, startedAt}`;
  `SERVICE = "mistral-vibe-omp"` is the reuse contract (`/health` and `/healthz` report it).
  Clients read the file; they never probe ports.
- `takeLock()`/`releaseLock()` with `LOCK_FILE`, `LOCK_STALE_MS = 30s`, so concurrent hosts
  do not spawn two daemons. `releaseLock` only removes a lock this pid owns.
- Daemon branch guarded twice: `isBareRuntime()` refuses to daemonize from an agent host
  (omp.bin), and `MISTRAL_VIBE_NO_DAEMON=1` wins over an inherited `DAEMON=1`.
- Routes: `/healthz` (liveness, never touches network), `/health`, `/v1/models`,
  `/api/state`, `/v1/chat/completions`. Origin allowlist rejects browser-originated requests.
- `resolveRuntime()` deliberately never uses `process.execPath` — Termux execPath is
  `omp.bin`, which would start an agent session and recurse forever.

## 2026-12-07 — Upstream fidelity invariants

- Friendly model ids are what the picker shows; `WIRE_MODELS` translates at the upstream
  boundary. Wire ids stay accepted as aliases. Add new models to `WIRE_MODELS`,
  `REASONING_EFFORTS`, `MEASURED_MAX_TOKENS`, `FALLBACK_MODELS`, `providerModels()`.
- Vibe billing: request must carry the Vibe `User-Agent` (`MISTRAL_VIBE_VERSION`, default
  3.1.5) and `metadata.call_source: "vibe_code"`; otherwise traffic bills the API key's
  $30/month budget instead of the $300 Vibe allowance.
- Effort clamping: any level a model rejects is floored to `weakestEffort()` — a string
  outside the wire enum is a 422 for the whole turn. Tables are looked up with
  own-property checks to avoid `__proto__`/`constructor` hits.
- Truncated tool-call JSON is retried (`brokenToolCall`/`isCompleteJson`); a starved
  reasoning-only turn is retried at `low` without the client seeing the empty try
  (`stats.reasoningRetries`).
- Key pool: request `Authorization` > `MISTRAL_VIBE_KEY` > `~/.mistral-vibe/keys.json`
  (round-robin) > agent `auth.json` > `agent.db`. Cooldown 10 min on 401/403/429/5xx.
  `/api/state` exposes fingerprints only.
- `/api/state` `keys.list` shape (fingerprint + `cooldown_s`) is shared with the opencode
  plugin and `bin/vibe-quota.sh` — do not change without bumping both.

## 2026-12-07 — Gotchas

- `usage_percentage` from the budget endpoint is already a percent; do not multiply by 100.
- `/healthz` must not await `loadCatalog()`: the host probe times out at 0.8–1.5 s and would
  refuse to start a healthy daemon (measured 8 s catalog).
- `catalog` is cached 10 min (`CATALOG_TTL_MS`), budget 60 s (`BUDGET_TTL_MS`).
- Upstream rejections append one JSON line to `omp-errors.log`, rolling to `.1` at 256 KiB.
- README's "75 tests" is stale; suite reports 79 passing (2026-12-07).

## 2026-12-07 — Hostinger deployment (ssh alias `hostinger`)

- Host `srv1717893` (root, 2.25.152.34). omp 19.4.7 at `/root/.bun/bin/omp`; bun, node, git present.
- Old install was a loose `~/.omp/agent/extensions/mistral-vibe-quota.ts` (1229 lines,
  Vibe UA 3.1.4, md5 5145ca50…, from 2026-11-24) — not a tracked omp plugin. Backed up to
  `~/.omp/agent/extensions.bak/mistral-vibe-quota.ts.20261207-191636`, then removed.
- Replaced by `omp plugin install github:dumbzombies/mistral-vibe-pi` → `mistral-vibe-pi@1.2.0`
  in `/root/.omp/plugins`, md5 2905c58e… (identical to repo). No daemon was running before or after.
- `omp plugin doctor`: 7 ok, 0 warnings, 0 errors. Smoke on port 8899 (state dir `/tmp/mv-smoke`)
  served `/healthz`, `/health`, `/v1/models` (63 models). Config default model is still
  `mistral-vibe/deepseek-v4-1-flash-1017`, i.e. the wire alias, which 1.2.0 still accepts.

## 2026-12-07 — Bug hunt (confirmed defects, regressions in test/bughunt.test.ts)

Each entry reproduced against the extension with a throwaway upstream stub and a state dir
under `$PREFIX/tmp`. `test.failing` cases pass while the defect exists and fail once fixed.

1. Stream retry after visible text duplicates it. `attempt()` computes
   `retryable = ... (starved || broken !== undefined || ...)` without consulting `payload`,
   so a held-back truncated tool call retries even though text already reached the client.
   Measured: preamble twice, then `finish_reason: "stop"`.
2. `/api/state` builds `keys.list` from `keyPool()`, which excludes cooling keys, so a 401
   empties the list and `/vibe-usage` says "no key: run /login" although
   `MISTRAL_VIBE_KEY` is set. The sibling opencode plugin uses `configuredKeys()`.
3. Non-stream turns ignore client disconnect: `fetch`/`res.text()` carry no abort signal,
   so an abandoned request keeps billing. Stream path races an AbortController; non-stream
   does not.
4. No `Host` check. Origin is validated, but a DNS-rebinding GET with a foreign Host reads
   `/api/state` (key fingerprints, spend), and a POST spends quota.
5. Request key is not preferred: `nextKey()` round-robins the whole pool, and background
   reads (`/v1/models` on host startup, `/api/state`, budget) advance the index, so a chat
   turn can be billed to `MISTRAL_VIBE_KEY`/keys.json while `/login` holds the key.
6. `MV_STREAM_IDLE_MS="300s"` → `Number()` is NaN → `setTimeout(fn, NaN)` fires at 1 ms,
   aborting healthy streams as "idle".
7. Upgrade adoption: `/healthz` carries no build id and `ensureDaemon()` accepts any
   listener echoing the service name, so a pre-upgrade daemon keeps serving after the
   plugin is updated.
8. Module-scope daemon branch runs in host processes too: with `MISTRAL_VIBE_DAEMON=1` and
   an existing daemon, EADDRINUSE + own service name → `process.exit(0)` before
   `registerProvider`, so the host loads no provider.
9. `/api/state` has no `version` field although `bin/vibe-quota.sh` prints `.version`.

Test-suite defects fixed: two assertions compared `s.keys.configured` (a field that does
not exist) to itself, proving nothing; they now assert on `keys.list`/cooldown.

Termux: `os.tmpdir()` is `$PREFIX/tmp` and is writable; `/tmp` is not, and writing there
fails with EACCES (seen with a stray redirect).

## 2026-12-18 — 2.0.0: daemon-less in-process rewrite

### Architectural decision: drop the loopback daemon

The daemon architecture (spawned child, lock file, state file, `isBareRuntime` guard,
`resolveRuntime` PATH scan, `waitForHandshake` polling, build-id comparison, SIGTERM on
upgrade) was replaced with an ephemeral in-process `http.Server` on `127.0.0.1:0`.

Why: gemini-app2api's pi extension is 100% in-process. The daemon existed for key/catalog
state sharing across multiple omp instances — acceptable to give up. The benefits
(~350 fewer lines, no port allocation race, no stale state files, no unbounded spawn chain
risk) outweigh the loss of a shared cooldown table.

Key pattern: `getOrBindServer()` caches `bindServer(0)` as a module-level singleton
(`runningServer` promise). Each host process binds its own ephemeral port. OS picks it;
`server.address().port` is the actual port. `server.url` is `http://127.0.0.1:<port>/v1`.

### Constants removed

`STATE_FILE`, `LOCK_FILE`, `LOCK_STALE_MS`, `START_TIMEOUT_MS`, `PORT_ATTEMPTS`, the
module-global `listeningPort`. Also gone: `spawn` import, `openSync`, `rmSync`,
`writeFileSync`, `basename`, `resolve`, `fileURLToPath`.

`STATE_DIR` is kept — the error log (`omp-errors.log`) still lives there.
`PORT` constant removed; `MISTRAL_VIBE_PORT` env is now a no-op (accepted but ignored).
`MISTRAL_VIBE_DAEMON`/`MISTRAL_VIBE_NO_DAEMON` are accepted and ignored.
`MISTRAL_VIBE_RUNTIME` no longer used (no daemon to spawn).

### Wire API unchanged

All routes, shapes, and normalization preserved. `mode` is always `"in-process"` now.
`version: BUILD` where `BUILD = "2.0.0"`. `SERVICE = "mistral-vibe-omp"` unchanged.

### `/healthz` port

In the new code, each request reads `req.socket.localPort` for `/healthz` and `/health`
responses — accurate when multiple independent `bindServer(0)` calls are active (e.g.
tests spinning up fresh servers).

### Test count

91 tests (was 96). The 5-test drop: four daemon lifecycle tests (state-file reuse, lock
staleness, SIGTERM, spawn-runtime shim) replaced by 7 in-process server tests. Net gain
of 3 on that file; two tests removed elsewhere due to fixed-port refactors.

### package-meta.json

New `extensions/package-meta.json` follows the gemini-app2api pi pattern — `piExtensions`
array for pi publishing, separate from the root `package.json` (which keeps `pi.extensions`
for omp). Learned from ShawTim/gemini-app2api `extensions/pi/package-meta.json`.

### Gotchas

- Two concurrent `bindServer(0)` calls (e.g. test isolation) each get a different port
  and each correctly reports their own port in `/healthz`. They share nothing.
- `bun test` is the authority (91 tests). Pre-existing `tsc TS2504` on `for await (const
  chunk of req)` is unchanged — bun runs it fine.
- Error log (`omp-errors.log`) still at `STATE_DIR` = `~/.mistral-vibe/`; rolling still
  at 256 KiB. No other files written to that directory by the new code.
- `/api/state` returns `mode: "in-process"` regardless of env vars.

## 2026-12-18 — conformance parity with cfwork-relays/mistral-vibe-cfwork

The private `dumbzombies/cfwork-relays` monorepo (reachable only with `gh`, not plain
HTTPS) holds `mistral-vibe-cfwork/` — the Workers sibling of this plugin, same upstream,
same Vibe billing lane, materially ahead on wire correctness. Six behaviours were ported.

### Ported

1. **Allowlist request rebuild** (`CHAT_BODY_KEYS`, `sanitizeChatBody`, `MESSAGE_KEYS`,
   `sanitizeMessages`). Mistral validates a strict Pydantic schema; ANY undeclared key is
   a 422 `extra_forbidden` billed round trip. The old 3-field denylist left `logit_bias`,
   `seed`, `presence_penalty` and every future OpenAI field as a live landmine.
2. **Per-model sampling gate** (`gateSamplingFields`, `SINGLE_CHOICE_ONLY`,
   `TOP_LOGPROBS_CAP=20`). `top_k`/`logprobs`/`top_logprobs` are GLM-row only; `n>1` is
   refused by `deepseek-v4.1-flash` and `mistral-medium`.
3. **`service_tier` normalization** — `priority`/`fast` need an entitlement no probed plan
   holds (upstream 403 code 1919), refused locally; `default` dropped; `auto`/
   `standard_only` forwarded.
4. **Tier filtering** (`tierFromGrants`, `PAID_ONLY_SLUGS`, `FREE_TIER_EXTRAS`,
   `fetchGrantedModels`). The key's own `/v1/models` grant list decides the tier: free key
   sees granted slugs + `glm-5.3-flash` (only reachable as `zai-glm-5-3-flash-vibe-free`,
   which upstream never lists); probe failure serves the full catalog.
5. **Stream healing** — L2 tool-args repair ladder (`repairToolArgs`/`balanceJson`:
   raw parse → fenced-block → brace balance → concat-split → drop), role-first frame
   synthesis with state surviving retries, usage as a separate `{choices:[],usage}` chunk
   gated on `include_usage`, and a pure error frame instead of the illegal
   `finish_reason:"incomplete_reasoning"`.
6. **SSE heartbeat** `: ping\n\n` every 10 s during upstream silence.

### Bugs the conformance work exposed (both fixed)

- **Routing name collision.** `buildRouting` wrote the display-name key last, and upstream
  labels `mistral-large-4`, `mistral-large-4-0` and `mistral-large-latest` all
  `"mistral-large-4"`. `/v1/models/mistral-large-4` returned the `-latest` row — output
  ceiling 8192 instead of 262144 — so every client clamped against the wrong limit.
  Fix: ids and wire ids claim keys first; a display name may only fill an unclaimed key.
- **Triplicate rows for one model.** Dedupe keyed on the raw id, so the three spellings
  above each became a listed row with a different output limit. Fix: `WIRE_ALIASES` now
  enumerates the measured alias groups (mistral-large, mistral-medium, codestral, ministral,
  glm) and dedupe canonicalizes through `friendlyId`. Do NOT group on `name` —
  `magistral-medium-latest` carries `"mistral-medium-latest"` yet is a different model,
  and the OCR 3.0/4.1 rows would merge.

### Models contract: only chat models may be listed

The upstream grant list is 50+ ids covering embeddings, OCR, TTS, transcription and
moderation; only a minority answers `/v1/chat/completions`. Listing them all breaks the
contract — a picker offers `codestral-embed`, the user picks it, every turn 400s. `isChatModel`
filters on family markers (`embed`, `ocr`, `-tts`, `transcribe`, `realtime`, `-moderation`,
`-fim`, `voxtral`) and admits anything matching `FALLBACK_MODELS`. Result: 50 → 24 rows,
all 24 verified to answer chat.

### Gotchas

- `bun test` is the authority (101 tests). A probe script importing the extension must
  point at the repo path, not `~/.omp/plugins/node_modules/...` — importing the installed
  copy silently tests stale code (this cost a debugging cycle).
- Reasoning models starve at tiny `max_tokens` (3 tokens → 502 "exhausted max_tokens on
  reasoning"). That is the recovery working, not a broken model; verify catalog
  reachability at `max_tokens >= 2048`.
- `mistral-vibe-cfwork`'s `STREAM_IDLE_MS` is 300 s deliberately: it matches the real
  client's own idle timeout (vibe 3.2.3, `DEFAULT_API_STREAM_IDLE_TIMEOUT`). A 90 s relay
  cut killed turns the client would still have waited on.
