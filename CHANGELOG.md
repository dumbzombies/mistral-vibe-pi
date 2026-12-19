# Changelog

All notable changes to this project are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions
follow [Semantics](https://semver.org/) loosely (major.minor).

## [Unreleased]

### Changed
- Requests are rebuilt from an allowlist instead of patched by subtraction.
  Mistral validates a strict schema and answers 422 `extra_forbidden` for any
  undeclared key, so `store`, `logit_bias`, `seed`, `safety_identifier` and the
  rest of what OpenAI clients decorate a request with used to spend a billed
  round trip on a failure. Messages are rebuilt per role the same way, which
  also drops `reasoning_content` a client echoes back as history.
- Per-model sampling gate. `top_k` and `logprobs`/`top_logprobs` are served on
  the GLM rows only and answer 400 elsewhere; `n > 1` is refused by
  `deepseek-v4.1-flash` and `mistral-medium`. Those fields are now dropped or
  clamped per model before the request leaves, instead of billing a 400.
- `service_tier` is normalized to what upstream accepts. `priority` and `fast`
  need a separate entitlement no probed plan holds, so they are refused locally
  with a clear 400 rather than billing an upstream 403; `default` is dropped.
- `/v1/models` lists only what the key is entitled to. The key's own grant list
  decides the tier: a free key sees its granted slugs plus the `-vibe-free`
  spelling it is actually served under, a paid key sees everything, and a
  failed probe serves the full catalog rather than hiding models from a paying
  customer.
- `/v1/models` rows stop inventing prices. The Vibe plan bills a subscription
  allowance, not tokens, so every row now carries `pricing: null`,
  `pricing_known: false` and `pricing_source: "unknown"` instead of four
  fabricated `"0"` rates that price-sorting pickers read as "free".
- Rows gain `description` (per-model sentence for pickers that render a
  subtitle) and `capabilities.parallel_tool_calls`, which Mistral serves but the
  document withheld.

### Fixed
- A streamed turn no longer emits `finish_reason: "incomplete_reasoning"`, which
  is not an OpenAI value and makes strict SDKs throw. An incomplete reply now
  ends with a pure error frame — `choices: []` plus `error` — followed by
  `[DONE]`, so no client can read the failure as a stop.
- The first streamed payload chunk carries `delta.role: "assistant"`.
  `@ai-sdk/openai` drops content that arrives before the role frame, so a reply
  whose first chunk was a bare delta rendered empty. The role is sent once per
  turn, not once per attempt.
- A streamed tool call cut off mid-string is repaired by the L2 ladder (raw
  parse, fenced-block extraction, brace balancing, concat-split) instead of
  discarded. Only a call no rung can recover is dropped, and only then is the
  turn reported as truncated.
- Streamed usage is a separate `{choices: [], usage}` chunk after the finish
  frame, and only when the client sent `stream_options.include_usage`. It is
  never attached to the finish frame.

## [2.0.0] - 2026-12-18

### Changed
- The daemon is gone. The extension binds an `http.Server` on
  `127.0.0.1:0` inside the agent process when it loads; the OS picks the
  ephemeral port. There is no child process, no port scan from a fixed base,
  no `spawnDaemon()`, no handshake wait, no `SIGTERM` lifecycle, no runtime
  probe for `bun`/`node`, and no adoption of a foreign listener.
- No lock file and no state file: `~/.mistral-vibe/omp-server.json`,
  `omp-server.lock` and `omp-server.log` are no longer written or read, so a
  stale file can never point an agent at a dead or foreign server. The
  error log is unchanged.
- Two agents on one machine no longer share a single listener; each process
  owns its own ephemeral server. Nothing to reuse means nothing to race.
- `MISTRAL_VIBE_PORT`, `MISTRAL_VIBE_RUNTIME` and `MISTRAL_VIBE_DAEMON` no
  longer do anything; `MISTRAL_VIBE_STATE_DIR` now only locates the error log.
  `MISTRAL_VIBE_NO_DAEMON` is
  accepted and ignored, and is now the default state.
- `BUILD` is `2.0.0`; `SERVICE` stays `mistral-vibe-omp`. `/healthz`,
  `/health` and `/api/state` keep their shapes, with `mode` always
  `"in-process"` and `port` reporting the ephemeral port actually bound.

### Unchanged
- The OpenAI-compatible wire API: `/v1/models`, `/v1/models/{id}`,
  `/v1/chat/completions` (streaming and not), `/healthz`, `/health`,
  `/api/state`.
- The `/login` oauth form, `/vibe-usage`, the model tables, effort ladders,
  `max_tokens` clamping, key pool precedence and cooldown, stream idle guard,
  disconnect abort, truncated-tool-call retry and the loopback host check.

## [1.3.0] - 2026-12-11

### Added
- `GET /v1/models` now carries the full negotiation schema per row: `name`,
  `display_name`, `created`, `context_length`, `max_completion_tokens`,
  `top_provider`, `architecture.{input_modalities,output_modalities}`,
  `capabilities.{tools,vision,reasoning,…}`, `supported_parameters` and
  string-valued `pricing`. A picker or router that read a stub row picked the
  wrong context limit or dropped tools without an error.
- `GET /v1/models/{id}` answers for one model; unknown ids are `404` with
  `code: "model_not_found"`.
- Display names and wire ids are routable as `model` on the chat endpoints
  (`"Mistral Large 4 (Vibe)"` → `mistral-large-4-0`), resolved before clamping.
- `/healthz`, `/health` and `/api/state` report `version`, and a daemon is only
  adopted when its build matches the caller's.

### Changed
- `max_tokens`/`max_completion_tokens` are clamped to each model's output
  ceiling before the request leaves the process; a small value is never raised.
- `/v1/models` lists one row per model: alias and wire ids are routable but no
  longer appear as separate rows.
- `/api/state` `keys.list` and `/vibe-usage` count configured keys, so a key
  cooling after a 401 stays visible instead of reading as "no key".
- A non-stream turn now cancels its upstream fetch when the client disconnects,
  and both shapes share one disconnect controller.

### Fixed
- A truncated tool call no longer retries after text has already been streamed,
  which duplicated the preamble.
- A non-numeric `MV_STREAM_IDLE_MS` ("300s") falls back to the default instead
  of aborting healthy streams after ~1 ms.
- The request's own `Authorization` key is preferred over stored keys, so a
  `/login` key is not skipped because a background read advanced the round-robin.
- A request whose `Host` names a non-loopback host is refused (DNS rebinding).
- A host that inherited `MISTRAL_VIBE_DAEMON=1` registers its provider instead
  of exiting in the daemon branch before `registerProvider`.
- The truncated-tool-call error message reported `undefined` for the call index
  and argument length.

## [1.2.0] - 2026-11-29

### Changed
- Model ids are now the friendly ones the picker shows (`glm-5.3-flash`,
  `deepseek-v4.1-flash`, `mistral-large-4`, `mistral-medium`, `glm-5.3`) because
  the host renders the id, not the name; the plugin translates them to Mistral
  wire ids at the upstream boundary. Wire ids still work as aliases.

## [1.1.0] - 2026-11-29

### Changed
- Reasoning effort tables now match the measured endpoint exactly, including
  explicit `ultra` rows (`ultra` → `max` on GLM/DeepSeek, → `high` on Mistral
  Large/Medium); unknown levels still floor to the weakest accepted level.
- Output ceilings served to the client are the measured values (GLM
  131072, DeepSeek 128000, Mistral Large 262144, Medium 262144) instead of the
  stale 32768/16384.
- `/v1/models` now carries `max_output_tokens` for the measured models.
- `/api/state` serves `keys.list` (fingerprint + `cooldown_s` + `writable`),
  the same shape the opencode plugin and the shared quota scripts read.
- `/health` reports `service` and `port`, so a second agent can tell its own
  daemon from a foreign listener (the opencode reuse contract).
- Default Vibe `User-Agent` version is `3.1.5`.

### Added
- Parallel-stream stress test: three concurrent turns must not cross wires.
- CI, release tagging and Pages workflows.

## [1.0.0] - 2026-11-26

### Added
- Mistral Vibe provider for omp and pi: `/login` (with key validation before
  storing), `/vibe-usage`, shared daemon with port reuse, starved-turn
  recovery, truncated tool-call retry, key pool with cooldown, upstream error
  log, loopback origin allowlist.
