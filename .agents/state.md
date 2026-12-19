# State

## Goal

Maintain `mistral-vibe-pi` at **2.0.0**: Mistral Vibe as an omp plugin and pi package,
running fully in-process (no daemon), conforming to `llm-gateway-bible` /
`llm-gateway-standard`.

## Status (2026-12-18)

- `bun test`: **101 pass, 0 fail** (3 files, 606 expect calls).
- v2.0.0: daemon removed, in-process ephemeral `127.0.0.1:0` bind.
- Conformance parity with the private `cfwork-relays/mistral-vibe-cfwork` Worker ported in
  (requests are allowlist-rebuilt, per-model sampling gated, tier-filtered, streams healed).
- Installed and exercised end to end via
  `omp plugin install github:dumbzombies/mistral-vibe-pi`.

### Verified on the wire

- `/healthz` → `service:"mistral-vibe-omp"`, `version:"2.0.0"`, real ephemeral port.
- `/v1/models` → 24 chat rows on a free key, 0 invariant violations, 0 aliases listed,
  every listed id resolves via `/v1/models/{id}` and answers `/v1/chat/completions`
  (24/24 at `max_tokens:2048`).
- Row shape: `pricing:null` / `pricing_known:false` / `pricing_source:"unknown"`,
  `description`, `capabilities.{tools,vision,reasoning,streaming,json_mode,function_calling,
  parallel_tool_calls,prefill,assistant_last,top_k,logprobs}`.
- Allowlist: `store`/`logit_bias`/`seed`/`safety_identifier` never reach upstream;
  messages rebuilt per role (`developer`→`system`, `reasoning_content`/`name`/`audio` dropped);
  `max_completion_tokens`→`max_tokens`.
- Sampling gate: `top_k`/`logprobs`/`top_logprobs` dropped where the model 400s;
  `n:3`→`n:1` on `mistral-medium`; `top_logprobs:99`→`20` on GLM.
- `service_tier:"standard_only"` forwarded; `"priority"` refused locally with 400, no upstream call.
- Tier filter: free grant → 4 rows, paid grant → 7, failed probe → full 9-row fallback.
- Stream healing: unbalanced tool args repaired to valid JSON; role-first frame exactly once;
  no `finish_reason:"incomplete_reasoning"` emitted; incomplete turn → `choices:[]` + `error`;
  usage chunk only under `include_usage:true`, never on the finish frame.
- Heartbeat: `: ping` at 10 s cadence during upstream silence (measured +10.1 s, +20.1 s),
  content intact, `[DONE]` present.

## Blockers

None.

## Next actions

- Commit the conformance work (`extensions/mistral-vibe-quota.ts`, `test/`, CHANGELOG).
- Optional follow-ups (not started, not promised):
  - `retryAfter` still hardcoded `"60"`; standard wants upstream `Retry-After` honoured.
  - Cooldowns have no ±10 % jitter.
  - `isChatModel` uses family markers; an explicit upstream `completion_chat` capability
    would replace the guesswork if Mistral ever publishes one.
  - Hostinger host still runs `mistral-vibe-pi@1.2.0` (see memory 2026-12-07).
