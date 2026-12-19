// Mistral Vibe for omp and pi — the extension is the server, in this process.
//
// `default(pi)` binds an `http.Server` on 127.0.0.1:0 (the OS picks a free
// port) and points the provider at it. There is no child process, no port
// negotiation, no state file, no lock: the lifetime of the socket is the
// lifetime of the host that loaded the extension, so there is nothing to
// reconcile and nothing to leak.
//
// The earlier design ran one detached daemon per user and had every plugin act
// as a client of it, because several omp copies bound 8790, 8791, … with
// separate catalog/budget caches. An ephemeral in-process bind solves the same
// collision without a second process: the port is chosen by the kernel, so two
// hosts never contend, and each host owns its own caches deliberately — the
// upstream budget is read per request anyway.
//
// What it does that a plain baseUrl cannot:
//   - sends the Vibe User-Agent and `metadata.call_source`, so spend lands on
//     the $300 monthly allowance
//   - clamps `reasoning_effort` per model (each accepts its own subset)
//   - turns typed content parts into `content` + `reasoning_content`
//   - strips `reasoning_content` from replayed assistant turns (Mistral 422s it)
//   - ASCII-escapes SSE payloads so a chunk-splitting transport cannot mangle them
//
// Key: `/login` (per request) > MISTRAL_VIBE_KEY > ~/.mistral-vibe/keys.json.
// The /login entry comes from pi's native-provider path: the extension imports
// pi-ai, builds a Provider with a real auth.apiKey.login, and registers the
// object form. omp/pi store the entered key in auth.json ("mistral-vibe"); the
// server reads it per request (credentialKeys()), so login works mid-session.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------- constants ----------

const UPSTREAM = process.env.MISTRAL_BASE ?? "https://api.mistral.ai";
const KEYS_FILE = process.env.VIBE_KEYS ?? join(homedir(), ".mistral-vibe", "keys.json");
// Tokens stored by the host's /login flow (omp keeps apiKey credentials in its
// agent auth.json). Read per request; a /login during a live session takes
// effect on the next call without a restart.
function agentAuthFiles(): string[] {
  const agentDir = process.env.PI_AGENT_DIR ?? process.env.OMP_AGENT_DIR ?? join(homedir(), ".omp", "agent");
  return [join(agentDir, "auth.json"), join(homedir(), ".config", "opencode", "auth", "auth.json")];
}
const SERVICE = "mistral-vibe-omp";
/**
 * Identity of the code in this file, reported by `/healthz` and `/api/state`.
 *
 * Hosts and scripts compare it, and an upgrade that changes a wire-visible
 * shape (model ids, effort clamps, a route's payload) must bump it in the same
 * commit. 2.0.0 is the in-process build: no daemon, no state file, no shared
 * port.
 */
const BUILD = "2.0.0";
const STATE_DIR = process.env.MISTRAL_VIBE_STATE_DIR ?? join(homedir(), ".mistral-vibe");
const ERROR_LOG = join(STATE_DIR, "omp-errors.log");
const ERROR_LOG_MAX = 262144;
const CATALOG_TTL_MS = 10 * 60 * 1000;
const BUDGET_TTL_MS = 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const COOLDOWN_MS = 10 * 60 * 1000;
// Retried: auth rejections and rate/throughput limits (another key may work),
// plus transient 5xx, which Mistral returns during brief upstream failures.
const RETRY_STATUS = new Set([401, 403, 429, 500, 502, 503, 504]);
// Bounded: a 5xx retry is cheap and fast, so two extra attempts are safe. A 429
// or auth failure already skipped other keys above, so retrying is pointless.
const MAX_ATTEMPTS = 3;

// ---------- host API (structurally compatible with pi and omp) ----------

type Ui = { notify(message: string, type?: "info" | "warning" | "error"): void };
type CommandCtx = { hasUI?: boolean; ui?: Ui };

type ProviderModel = {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};

type OAuthCredentials = { refresh: string; access: string; expires: number };
type OAuthCallbacks = {
  onAuth?(info: { url: string; instructions?: string }): void;
  onPrompt(prompt: { message: string; type?: "text" | "secret" }): Promise<string>;
  onProgress?(message: string): void;
  onDeviceCode?(info: { userCode: string; verificationUri: string }): void;
  signal?: AbortSignal;
};

type Pi = {
  registerProvider(
    // Object form (native pi-ai Provider) or config form.
    nameOrProvider: string | unknown,
    config?: {
      name?: string;
      baseUrl?: string;
      apiKey?: string;
      api?: string;
      compat?: Record<string, unknown>;
      models?: ProviderModel[];
      oauth?: {
        name: string;
        loginLabel?: string;
        login(callbacks: OAuthCallbacks): Promise<OAuthCredentials>;
        refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials>;
        getApiKey(credentials: OAuthCredentials): string;
      };
    },
  ): void;
  registerCommand(
    name: string,
    options: { description?: string; handler: (args: string, ctx: CommandCtx) => unknown },
  ): void;
};

// ---------- small helpers ----------

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : undefined;
}

function vibeVersion(): string {
  return process.env.MISTRAL_VIBE_VERSION || "3.1.5";
}

function userAgent(): string {
  return `mistral-client-python/Mistral-Vibe/${vibeVersion()}`;
}

// ---------- key pool ----------

const cooldown = new Map<string, number>();
let rrIndex = 0;

function diskKeys(): string[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(KEYS_FILE, "utf8"));
    if (Array.isArray(raw)) return raw.filter((k): k is string => typeof k === "string" && !!k);
    const keys = rec(raw)?.keys;
    if (Array.isArray(keys)) return keys.filter((k): k is string => typeof k === "string" && !!k);
    const one = rec(raw)?.key;
    return typeof one === "string" && one ? [one] : [];
  } catch {
    return [];
  }
}

/**
 * API key stored by the host's /login flow (auth.json). omp/pi entries look
 * like { type: "api_key", key: "..." }; opencode's like { type: "api",
 * key: "..." }. Read on demand, so a /login during a live session is picked
 * up by the very next request without a restart.
 */
function credentialKeys(): string[] {
  const out: string[] = [];
  for (const file of agentAuthFiles()) {
    try {
      const entry = rec(JSON.parse(readFileSync(file, "utf8"))?.["mistral-vibe"]);
      const key = entry?.key;
      if (typeof key === "string" && key.length > 0) out.push(key);
    } catch {
      // No auth store for this host — nothing to add.
    }
  }
  out.push(...sqliteCredentialKeys());
  return out;
}

/**
 * omp ≥18 keeps `/login` credentials in `<agentDir>/agent.db`
 * (`auth_credentials`, `credential_type = 'oauth'`, JSON in `data`), not in
 * auth.json. Without this the quota command says "no key" on a package install
 * even though chat works: chat reads the key from the request's Authorization
 * header, quota has no request to read. Loaded lazily so a host without
 * `node:sqlite` (or an older omp) degrades to auth.json only.
 */
function sqliteCredentialKeys(): string[] {
  const agentDir = process.env.PI_AGENT_DIR ?? process.env.OMP_AGENT_DIR ?? join(homedir(), ".omp", "agent");
  const dbPath = join(agentDir, "agent.db");
  try {
    if (!statSync(dbPath).isFile()) return [];
  } catch {
    return [];
  }
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => {
        prepare(sql: string): { all(...params: unknown[]): unknown[] };
        close(): void;
      };
    };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT data FROM auth_credentials WHERE provider = ? AND credential_type = 'oauth' ORDER BY updated_at DESC")
        .all("mistral-vibe") as { data: string }[];
      const keys: string[] = [];
      for (const row of rows) {
        try {
          const data = JSON.parse(String(row.data)) as { access?: unknown; refresh?: unknown };
          for (const candidate of [data.access, data.refresh]) {
            if (typeof candidate === "string" && candidate.startsWith("mstrl_")) keys.push(candidate);
          }
        } catch {
          // a malformed row must not hide the others
        }
      }
      return keys;
    } finally {
      db.close();
    }
  } catch {
    // node:sqlite missing, a locked DB, or a schema change: auth.json/env still apply.
    return [];
  }
}

/** Every usable key, in precedence order, ignoring cooldown. */
function configuredKeys(requestToken?: string): string[] {
  const all = [requestToken, process.env.MISTRAL_VIBE_KEY, ...diskKeys(), ...credentialKeys()].filter(
    (k): k is string => typeof k === "string" && k.length > 0 && k !== "local",
  );
  return [...new Set(all)];
}

/** Keys that may be tried right now (not cooling down after an auth failure). */
function keyPool(requestToken?: string): string[] {
  return configuredKeys(requestToken).filter((k) => (cooldown.get(k) ?? 0) < Date.now());
}

/**
 * The key to try next, or `undefined` when all are cooling.
 *
 * The `Authorization` key outranks every stored key: it is the most specific
 * credential the caller has, and it is the one `/login` writes. Round-robin
 * must not displace it, or a chat turn bills `MISTRAL_VIBE_KEY`/keys.json
 * while the freshly entered key sits unused — measured: a request bearing its
 * own key was sent upstream with `MISTRAL_VIBE_KEY` instead, because the
 * `/v1/models` warm-up had already advanced the index.
 */
function nextKey(requestToken?: string): string | undefined {
  const pool = keyPool(requestToken);
  if (!pool.length) return undefined;
  if (requestToken && pool.includes(requestToken)) return requestToken;
  return pool[rrIndex++ % pool.length];
}

// ---------- Mistral content reshaping ----------

// Vibe returns typed parts: {type:"text"} plus
// {type:"thinking", thinking:[{type:"text"}]}. OpenAI clients want the text
// inline and the reasoning in a separate `reasoning_content` string.
// Fragments of one answer, so they concatenate with "". Joining with "\n" would
// inject newlines the model never wrote whenever upstream splits an answer into
// several text parts.
function textParts(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  return content
    .filter((p) => rec(p)?.type === "text" && typeof rec(p)?.text === "string")
    .map((p) => String(rec(p)?.text))
    .join("");
}

function reasoningText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    const p = rec(part);
    if (p?.type !== "thinking" || !Array.isArray(p.thinking)) continue;
    for (const inner of p.thinking) {
      const t = rec(inner);
      if (t?.type === "text" && typeof t.text === "string") out += t.text;
    }
  }
  return out;
}

// Measured on the live endpoint (2026-11-27; each table value is the nearest
// accepted wire level, never an escalation). Any level outside a model's set
// fails the whole turn with 400/422. Reasoning tokens are billed against
// `max_tokens`, so a level that starves output is a real failure mode: at
// effort=high the same prompt that produced 12.5k characters of text at
// effort=low spent 16379 of 16384 tokens on reasoning and returned zero visible
// text. Unknown levels therefore map to the weakest accepted level.
//
//   zai-glm-5-3[-flash]      low high max
//   deepseek-v4-1-flash-1017 none low high xhigh max
//   mistral-large-4-0        low medium high
//   mistral-medium-latest    none high
const GLM_EFFORT: Record<string, string> = {
  off: "low",
  none: "low",
  minimal: "low",
  low: "low",
  // `medium` is not accepted; route to low. Routing it to high is what made
  // ordinary turns return an empty reply.
  medium: "low",
  high: "high",
  xhigh: "high",
  max: "max",
  ultra: "max",
};
const DEEPSEEK_EFFORT: Record<string, string> = {
  off: "none",
  none: "none",
  minimal: "none",
  low: "low",
  medium: "low",
  high: "high",
  xhigh: "xhigh",
  max: "max",
  ultra: "max",
};
const LARGE_EFFORT: Record<string, string> = {
  off: "low",
  none: "low",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
  ultra: "high",
};
const NO_LOW: Record<string, string> = {
  off: "none",
  none: "none",
  minimal: "none",
  low: "none",
  medium: "none",
  high: "high",
  xhigh: "high",
  max: "high",
  ultra: "high",
};

/**
 * Friendly ids the agent shows in its picker, mapped to the wire ids Mistral
 * accepts. The host's model picker renders `model.id` (not `model.name`), and
 * `zai-glm-5-3-flash` reads as a wire id there — so the id is friendly and this
 * map translates at the upstream boundary. Wire ids stay accepted as aliases.
 */
const WIRE_MODELS: Record<string, string> = {
  "glm-5.3-flash": "zai-glm-5-3-flash",
  "glm-5.3": "zai-glm-5-3",
  "deepseek-v4.1-flash": "deepseek-v4-1-flash-1017",
  "mistral-large-4": "mistral-large-4-0",
  "mistral-medium": "mistral-medium-latest",
};

/**
 * Raw upstream slugs accepted as input that normalise to a friendly id
 * downstream. Never listed in /v1/models — a routing alias, not a row — and the
 * response `model` is always the friendly id, never the raw slug.
 *
 * `glm-5.3-flash` reaches a free-tier key only under
 * `zai-glm-5-3-flash-vibe-free`: the plain `zai-glm-5-3-flash` answers 403
 * tier_not_allowed. A paid key accepts both, so the alias resolves either way.
 */
const WIRE_ALIASES: Record<string, string> = {
  "zai-glm-5-3-flash-vibe-free": "glm-5.3-flash",
  // Upstream lists the same weights under dated, `-latest` and legacy
  // spellings, all with one display name. Grouping on the name is not safe —
  // `magistral-medium-latest` carries `mistral-medium-latest` yet is a
  // different model — so the aliases are enumerated from the live catalog
  // instead. Only spellings proven to name identical weights belong here.
  "mistral-large-4-0": "mistral-large-4",
  "mistral-large-latest": "mistral-large-4",
  "mistral-medium-latest": "mistral-medium",
  "mistral-medium-3-5": "mistral-medium",
  "mistral-medium-3.5": "mistral-medium",
  "mistral-medium-3": "mistral-medium",
  "mistral-medium-2604": "mistral-medium",
  "codestral-2508": "codestral-latest",
  "mistral-code-latest": "codestral-latest",
  "mistral-code-fim-latest": "codestral-latest",
  "ministral-14b-2512": "ministral-14b-latest",
  "ministral-8b-2512": "ministral-8b-latest",
  "ministral-3b-2512": "ministral-3b-latest",
  "zai-glm-5": "glm-5.3",
  "zai-glm-latest": "glm-5.3",
  "glm-5-latest": "glm-5.3",
};

/** Wire id for any accepted model id (friendly, aliased slug, or already wire). */
function wireModel(model: unknown): string {
  const id = String(model ?? "");
  if (Object.hasOwn(WIRE_MODELS, id)) return WIRE_MODELS[id];
  // An aliased upstream slug routes to the canonical wire id of its model.
  if (Object.hasOwn(WIRE_ALIASES, id)) {
    const friendly = WIRE_ALIASES[id];
    return Object.hasOwn(WIRE_MODELS, friendly) ? WIRE_MODELS[friendly] : friendly;
  }
  return id;
}

/** Friendly id for a wire id; models without an alias keep their wire id. */
function friendlyId(wire: string): string {
  // A free-tier deployment slug names the same weights as its paid twin, so it
  // must collapse to the one listed row instead of adding a duplicate.
  if (Object.hasOwn(WIRE_ALIASES, wire)) return WIRE_ALIASES[wire];
  for (const [friendly, target] of Object.entries(WIRE_MODELS)) {
    if (target === wire) return friendly;
  }
  return wire;
}

const REASONING_EFFORTS: Record<string, Record<string, string>> = {
  "zai-glm-5-3": GLM_EFFORT,
  "zai-glm-5-3-flash": GLM_EFFORT,
  "deepseek-v4-1-flash-1017": DEEPSEEK_EFFORT,
  "mistral-large-4-0": LARGE_EFFORT,
  "mistral-medium-latest": NO_LOW,
};

function mapReasoning(effort: unknown, model: unknown): string | undefined {
  if (effort === undefined || effort === null || effort === "") return undefined;
  model = wireModel(model);
  // Own-property lookups only: a model or effort named "constructor", "__proto__"
  // or "toString" would otherwise resolve to an Object.prototype member and turn
  // reasoning_effort into an inherited value (or `{}`).
  const table = Object.hasOwn(REASONING_EFFORTS, String(model)) ? REASONING_EFFORTS[String(model)] : undefined;
  // Unlisted model: nothing to clamp against, so the client's value stands.
  if (!table) return String(effort);
  if (Object.hasOwn(table, String(effort))) return table[String(effort)];
  // A level the model does not accept must never reach Mistral verbatim: any
  // string outside {none,minimal,low,medium,high,xhigh,max} is a 422 for the
  // whole turn (measured: `off`, `true`, `default`). Floor to the weakest wire
  // level instead — reasoning tokens are billed against max_tokens, so the
  // cheapest level is the safe direction.
  return weakestEffort(table);
}

/** The lowest-cost wire level in a clamp table. */
function weakestEffort(table: Record<string, string>): string {
  const wire = [...new Set(Object.values(table))];
  return wire.sort((a, b) => (EFFORT_RANK[a] ?? 0) - (EFFORT_RANK[b] ?? 0))[0];
}

/**
 * A client-visible refusal this server decided itself.
 *
 * Thrown from `normalizeBody` so the caller can answer 400 without spending a
 * billed upstream round trip: an entitlement-gated `service_tier` reaches an
 * upstream 403 that reads like a dead key, and any other unsupported value is a
 * 422 the client cannot act on.
 */
class LocalRefusal extends Error {}

/**
 * Per-role allowlists for upstream `messages` entries.
 *
 * The upstream schema is strict: ANY key outside the role's set is answered
 * with 422 `extra_forbidden` on every model (measured on mistral-large-4,
 * glm-5.3-flash and deepseek-v4.1-flash). That includes the `reasoning_content`
 * this relay itself adds to completions, which clients echo back as history,
 * plus `name`, `audio`, `refusal`, `function_call` and any unknown field. So
 * messages are rebuilt from the allowlist rather than patched by subtraction.
 *
 * `tool_calls` and `tool_call_id` are the decorated keys upstream does accept;
 * they must survive or tool history breaks.
 */
const MESSAGE_KEYS: Record<string, readonly string[]> = {
  // `prefix` is accepted only on an assistant message (it turns that message
  // into a prefill); every model that rejects prefill 400s on it, so the inlet
  // strips it for those models after sanitising.
  assistant: ["role", "content", "tool_calls", "prefix"],
  tool: ["role", "content", "tool_call_id"],
};
/** Every other role keeps only the bare OpenAI minimum. */
const DEFAULT_MESSAGE_KEYS: readonly string[] = ["role", "content"];

/**
 * Rebuild a chat `messages` array from the upstream per-role allowlist.
 *
 * Values are copied by reference (no deep clone); the input array and its
 * objects are never mutated. Non-array input and non-object entries pass
 * through untouched, and unknown roles fall back to `role` + `content`.
 *
 * The `developer` role is rewritten to `system`: upstream accepts only
 * system/user/assistant/tool and answers `union_tag_invalid` on anything else,
 * so a client using OpenAI's newer role would 422 on every model.
 */
function sanitizeMessages(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const source = entry as Rec;
    const role = typeof source.role === "string" ? source.role : "";
    const allowed = MESSAGE_KEYS[role] ?? DEFAULT_MESSAGE_KEYS;
    const copy: Rec = {};
    for (const key of allowed) if (key in source) copy[key] = source[key];
    if ("role" in copy && copy.role === "developer") copy.role = "system";
    return copy;
  });
}

/**
 * Body-level allowlist for the OpenAI chat-completions wire.
 *
 * Upstream validates the body against a strict Pydantic schema: any key it does
 * not declare is a 422 `extra_forbidden` at `loc ["body", <key>]` — the live
 * failure was `store`, and the same error shape is documented for messages.
 * OpenAI clients decorate every request with fields Mistral never adopted
 * (`store`, `logit_bias`, `safety_identifier`, ...), so the body is rebuilt
 * from exactly the declared keys instead of forwarded verbatim.
 *
 * Membership is the documented ChatCompletionRequest schema (docs.mistral.ai
 * `llms-full.txt`, top-level request fields) restricted to what this relay
 * serves: `stream_options.include_usage` is required by Mistral's own streaming
 * notes, `prompt_cache_key` is the cache part, `random_seed` is the
 * reproducible-sampling field. An OpenAI `seed` is absent because upstream's
 * name is `random_seed`; forwarding `seed` would 422. Sampling extras measured
 * live as accepted somewhere (`top_k`, `logprobs`, `top_logprobs`,
 * `service_tier`) are listed here and then narrowed per model by
 * `gateSamplingFields`, while the ones that answer 400 or 5xx on EVERY model
 * (`min_tokens`, `repetition_penalty`, `prediction`, `prompt_logprobs`,
 * `suffix`, `prompt_mode`, `guardrails`, `watermarking`) are dropped rather
 * than guessed at, and `max_completion_tokens` is absent because the budget
 * clamp already rewrote it to `max_tokens`.
 *
 * Values are copied by reference; the input body is never mutated.
 */
const CHAT_BODY_KEYS: readonly string[] = [
  "model",
  "messages",
  "max_tokens",
  "temperature",
  "top_p",
  "stop",
  "stream",
  "stream_options",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "response_format",
  "reasoning_effort",
  "metadata",
  "random_seed",
  "n",
  "presence_penalty",
  "frequency_penalty",
  "prompt_cache_key",
  "safe_prompt",
  // Measured per model (2026-12-12), so membership here is only half the story:
  // `top_k` and `logprobs`/`top_logprobs` answer 400 on every model but the GLM
  // rows ("top_k sampling is not enabled for this model", "Logprobs are not
  // enabled for this model"), and `service_tier` is accepted everywhere. The
  // rest of the gate lives in `sanitizeChatBody`, which knows the model.
  "top_k",
  "logprobs",
  "top_logprobs",
  "service_tier",
];

/**
 * The `service_tier` values this relay forwards, spelled as upstream expects.
 *
 * Upstream's Pydantic enum is `auto|priority|fast|standard_only`; `priority`
 * and `fast` are entitlement-gated (`ENTITLEMENT_GATED_TIERS`) and never
 * forwarded, so they are not listed here. The match is case- and
 * whitespace-sensitive ("AUTO", "auto " and "default" all answer 422).
 * OpenAI's own enum additionally has `default`, `flex` and `scale`, which
 * upstream never declared.
 */
const SERVICE_TIERS: readonly string[] = ["auto", "standard_only"];

/**
 * Tiers behind a SEPARATE entitlement that no probed key holds: requesting one
 * answers 403 priority_service_tier_not_entitled (code 1919) even on the $300
 * Vibe Pro plan (measured 2026-12-12, re-verified 2026-12-13). Refused locally
 * so the caller gets a clear 400 instead of a billed round trip into a refusal
 * that reads like a dead credential. A key that actually has the add-on can
 * call upstream directly; widening this needs a live-entitled key to test.
 */
const ENTITLEMENT_GATED_TIERS: readonly string[] = ["priority", "fast"];

interface ServiceTierDecision {
  /** The value to forward, or undefined to drop the field. */
  tier?: string;
  /** A client-visible refusal, when the value cannot be honoured at all. */
  reject?: string;
}

/**
 * Normalize a downstream `service_tier` onto what upstream accepts.
 *
 * Case and surrounding whitespace are normalized, because the upstream enum is
 * exact and a case variant would otherwise spend a billed round trip on a 422.
 * OpenAI's `default` means "the account default", which is exactly what
 * dropping the field asks for, so it is dropped. A tier this relay cannot
 * provide (`flex`, `scale`, or junk) is refused locally: silently dropping it
 * would bill the caller at a tier they did not ask for.
 *
 * `priority` and `fast` are refused locally (`ENTITLEMENT_GATED_TIERS`):
 * entitlement is a property of the key, not of the request, and every probed
 * plan answers 403.
 */
function normalizeServiceTier(raw: unknown): ServiceTierDecision {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return { reject: "service_tier must be a string" };
  const level = raw.trim().toLowerCase();
  if (level === "" || level === "default") return {};
  if (ENTITLEMENT_GATED_TIERS.includes(level)) {
    return {
      reject: `service_tier "${level}" requires a separate priority-service entitlement upstream (403 priority_service_tier_not_entitled on every probed plan); omit service_tier or use "auto"`,
    };
  }
  if (SERVICE_TIERS.includes(level)) return { tier: level };
  return {
    reject: `service_tier ${JSON.stringify(raw)} is not supported upstream; supported values: ${SERVICE_TIERS.join(", ")}`,
  };
}

/**
 * Rebuild an OpenAI-wire request body from the upstream allowlist.
 *
 * Silent by design, like `sanitizeMessages`: a client field the relay can drop
 * without changing the answer is not worth a local 400.
 */
function sanitizeChatBody(body: Rec): Rec {
  const copy: Rec = {};
  for (const key of CHAT_BODY_KEYS) if (key in body) copy[key] = body[key];
  return copy;
}

/** Wire-level ordering, for walking an effort ladder downwards. */
const EFFORT_RANK: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/**
 * The effort levels a model actually accepts, strongest first.
 *
 * Derived from the model's own clamp table rather than hardcoded: a naive retry
 * at "low" would 400 on `mistral-medium-latest`, which accepts only
 * {none, high}, and would fail to fall back to `none` on a model that has it.
 */
/** The next weaker wire level after `current`, or undefined at the bottom. */
function nextLowerEffort(model: unknown, current: unknown): string | undefined {
  const ladder = effortLadder(model);
  if (!ladder.length) return undefined;
  const idx = ladder.indexOf(String(current));
  // An unrecognised level (no reasoning_effort was sent) starts from the top.
  if (idx === -1) return ladder.length > 1 ? ladder[ladder.length - 1] : undefined;
  return ladder[idx + 1];
}

function normalizeBody(body0: Rec): Rec {
  // Rebuild the body from the upstream allowlist before anything else reads it:
  // any key Mistral does not declare is a 422 extra_forbidden for the whole
  // turn, and OpenAI clients decorate every request with fields upstream never
  // adopted (`store`, `logit_bias`, `seed`, `safety_identifier`, ...).
  const out: Rec = sanitizeChatBody(body0);
  if ("messages" in out) out.messages = sanitizeMessages(out.messages);
  // The budget alias has to be read from the input: the allowlist has no
  // `max_completion_tokens`, because the clamp rewrites it to `max_tokens`
  // here.
  if (body0.max_completion_tokens !== undefined) {
    out.max_tokens ??= body0.max_completion_tokens;
  }
  // Resolve the model first, so a display name or wire alias clamps against the
  // right ceiling and maps to the right wire id. The picker shows friendly ids
  // and some clients copy `name`; Mistral only knows the wire ids.
  if (typeof out.model === "string") {
    const row = routing?.get(out.model.toLowerCase()) ?? routing?.get(wireModel(out.model).toLowerCase());
    out.model = wireModel(row?.id ?? out.model);
  }
  // Clamp the output budget to the model's declared ceiling, before anything
  // else touches it: an over-ask is a hard upstream 400 mid-conversation, and
  // agents routinely send a flat 32000 regardless of model. Never clamp upward
  // — a request for 100 stays 100. Applied here so the streaming and
  // non-streaming paths share one rule; the count the client sent is not
  // recoverable afterwards, so this must happen before the fetch.
  const declared = outputLimit(out.model);
  const requested = typeof out.max_tokens === "number" && Number.isFinite(out.max_tokens) ? out.max_tokens : undefined;
  out.max_tokens = Math.min(requested ?? declared, declared);
  // Per-model sampling gate: `top_k`, `logprobs` and `top_logprobs` are in the
  // allowlist because SOME model accepts them, and answer 400 on every other
  // one. Narrowed here, where the resolved model is already known.
  gateSamplingFields(out, resolveCatalogId(out.model));
  // Mistral rejects greedy sampling unless top_p is exactly 1
  // (400 invalid_request_greedy_sampling). Clients that set temperature 0 and
  // leave top_p at their default would otherwise fail every request.
  if (out.temperature === 0 && out.top_p !== 1) out.top_p = 1;
  if (out.reasoning_effort !== undefined) {
    const mapped = mapReasoning(out.reasoning_effort, out.model);
    if (mapped === undefined) delete out.reasoning_effort;
    else out.reasoning_effort = mapped;
  }
  // Billing attribution: the Vibe UA alone stopped routing spend on 2026-11-25;
  // upstream now keys on a non-empty `metadata.call_source` (value not checked).
  const meta = rec(out.metadata) ?? {};
  out.metadata = { ...meta, call_source: "vibe_code" };
  // `service_tier` is refused, forwarded or dropped. An entitlement-gated tier
  // is a 403 upstream even on the Pro plan, and a stray case variant is a 422:
  // both are decided here so neither spends a billed round trip.
  if ("service_tier" in out) {
    const tier = normalizeServiceTier(out.service_tier);
    if (tier.reject !== undefined) throw new LocalRefusal(tier.reject);
    if (tier.tier === undefined) delete out.service_tier;
    else out.service_tier = tier.tier;
  }
  return out;
}

function normalizeResponse(data0: unknown): unknown {
  const data = rec(data0);
  const choices = data?.choices;
  if (!Array.isArray(choices)) return data0;
  for (const c of choices) {
    const choice = rec(c);
    if (!choice) continue;
    const message = rec(choice.message);
    if (message && Array.isArray(message.content)) {
      const reasoning = reasoningText(message.content);
      message.content = textParts(message.content);
      if (reasoning) message.reasoning_content = reasoning;
    }
    const delta = rec(choice.delta);
    if (delta && Array.isArray(delta.content)) {
      const reasoning = reasoningText(delta.content);
      delta.content = textParts(delta.content);
      if (reasoning) delta.reasoning_content = reasoning;
    }
  }
  return data0;
}

/**
 * Whether a tool call's accumulated `arguments` string is complete JSON.
 *
 * Deliberately cheap rather than `JSON.parse`: arguments stream in fragments and
 * are only assembled here, so a parse attempt on every delta would be O(n²). A
 * bracket/brace depth walk that respects string escapes decides the same thing
 * for the only failure mode that matters — a value cut off mid-string or
 * mid-object, which leaves the depth positive or the string open.
 */
function isCompleteJson(args: string): boolean {
  const s = args.trim();
  if (!s || (s[0] !== "{" && s[0] !== "[")) return true; // not an object: nothing to balance
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of s) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
  }
  return depth === 0 && !inString;
}

/** The first tool call whose accumulated `arguments` are not complete JSON. */
function brokenToolCall(toolArgs: Map<number, string>): { index: number; args: string } | undefined {
  for (const [index, args] of toolArgs) {
    if (args.trim() !== "" && !isCompleteJson(args)) return { index, args };
  }
  return undefined;
}

/**
 * Close any unclosed braces/brackets. Returns null when the input is not a
 * valid prefix of a JSON object/array (e.g. a bare truncated string mid-key).
 * Never edits string literals — it only appends closers at the end.
 */
function balanceJson(s: string): string | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of s) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack.length === 0) return null; // extra closer — corrupt
      stack.pop();
    }
  }
  if (inString) return null; // truncated inside a string — corrupt
  return s + stack.reverse().join("");
}

/**
 * L2 tool-args repair ladder (stream-healing.md §3).
 *
 * Runs in order:
 *   1. raw JSON.parse  — the happy path
 *   2. fenced-block extraction  — ```json ... ``` wrapping
 *   3. brace/bracket balancing  — append missing closers
 *   4. concat-split  — handle `}{` double-object streams
 *   5. drop  — return null; caller omits the call
 *
 * Never edits string literals; never fabricates `{}` for non-`{}` content.
 * Returns the repaired string on success, or null to drop the call.
 */
function repairToolArgs(raw: string): string | null {
  const s = raw.trim();
  if (s === "") return null;

  // Rung 1: raw parse.
  try {
    JSON.parse(s);
    return s;
  } catch {
    // fall through
  }

  // Rung 2: fenced-block extraction — ``` or ```json ... ``` wrapper.
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) {
    const inner = fence[1].trim();
    try {
      JSON.parse(inner);
      return inner;
    } catch {
      // fall through
    }
  }

  // Rung 3: brace/bracket balancing — only for objects/arrays.
  if (s[0] === "{" || s[0] === "[") {
    const balanced = balanceJson(s);
    if (balanced !== null) {
      try {
        JSON.parse(balanced);
        return balanced;
      } catch {
        // fall through
      }
    }
  }

  // Rung 4: concat-split — `}{` or `][` means two concatenated objects; take the first.
  const concatIdx = s.indexOf("}{");
  const concatIdxArr = s.indexOf("][");
  const splitAt = concatIdx >= 0 ? concatIdx + 1 : concatIdxArr >= 0 ? concatIdxArr + 1 : -1;
  if (splitAt > 0) {
    const first = s.slice(0, splitAt);
    try {
      JSON.parse(first);
      return first;
    } catch {
      // fall through
    }
  }

  // Rung 5: drop.
  return null;
}

/**
 * Rewrite the held tool-call fragments of `index` so their concatenation is
 * `args` — a repaired call must arrive as one valid JSON document, and the
 * client concatenates every fragment it is given.
 */
function rewriteHeldArgs(held: Rec[], repaired: Map<number, string>): void {
  const written = new Set<number>();
  for (const frame of held) {
    const choices = Array.isArray(frame.choices) ? frame.choices : [];
    for (const rawChoice of choices) {
      const choice = rec(rawChoice);
      const delta = rec(choice?.delta);
      if (!delta || !Array.isArray(delta.tool_calls)) continue;
      for (const rawCall of delta.tool_calls) {
        const call = rec(rawCall);
        if (!call) continue;
        const index = typeof call.index === "number" ? call.index : 0;
        const fixed = repaired.get(index);
        if (fixed === undefined) continue;
        const fn = rec(call.function) ?? {};
        call.function = { ...fn, arguments: written.has(index) ? "" : fixed };
        written.add(index);
      }
    }
  }
}

/**
 * State that must survive a retry. A retried attempt starts a new upstream
 * stream, but the client is still reading the same assistant turn — so the
 * role frame is sent once for the whole turn, never once per attempt.
 */
interface StreamShape {
  /** Whether `delta.role: "assistant"` has already been put on the wire. */
  roleSent: boolean;
}

// Mistral coalesces a content/tool delta with finish_reason into one chunk;
// OpenAI SDKs flush tool-call state only on a dedicated finish chunk.
function normalizeStreamChunk(evt0: unknown, stream: StreamShape): unknown[] {
  const out = normalizeResponse(evt0) as Rec;
  const choices = out.choices;
  // `usage` never rides on a payload or finish frame: a client that asked for
  // accounting gets one `choices: []` chunk after the finish instead (gold
  // standard §3 S4), so it is stripped here and re-queued by the caller.
  const { usage: _usage, ...rest } = out;
  if (!Array.isArray(choices)) return [rest];
  const choice = rec(choices[0]);
  const delta = rec(choice?.delta);
  const prefix: unknown[] = [];
  if (delta) {
    if (stream.roleSent) {
      // Exactly one role per turn: a second one makes an SDK restart the message.
      delete delta.role;
    } else if (delta.role !== "assistant") {
      // L1 role-frame-missing: OpenAI's first payload chunk must carry
      // `delta.role: "assistant"`, or `@ai-sdk/openai` drops the content as
      // belonging to no message.
      stream.roleSent = true;
      prefix.push({ ...rest, choices: [{ index: choice?.index ?? 0, delta: { role: "assistant" }, finish_reason: null }] });
    } else {
      stream.roleSent = true;
    }
  }
  if (!choice?.finish_reason) return [...prefix, rest];
  const hasPayload =
    (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) ||
    (typeof delta?.content === "string" ? delta.content.length > 0 : Array.isArray(delta?.content));
  if (!hasPayload) return [...prefix, rest];
  return [
    ...prefix,
    { ...rest, choices: [{ ...choice, delta, finish_reason: null }] },
    { ...rest, choices: [{ ...choice, delta: {}, finish_reason: choice.finish_reason }] },
  ];
}

// SSE payloads stay ASCII: a transport that decodes each network chunk on its
// own (no streaming TextDecoder) mangles a multi-byte character split across
// chunks, so non-ASCII is emitted as \uXXXX escapes.
function sseJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * The synthetic turn-ending error frame for an incomplete reply.
 *
 * Per gold standard §7: never emit a finish_reason and an error on the same
 * frame. `incomplete_reasoning` used to ride here as a finish_reason because
 * omp's SDK dropped frames without `choices`; it is not an OpenAI value, and
 * strict SDKs throw on it. This is a pure error frame: `choices: []` plus
 * `error`, no finish_reason, so no client can read it as a stop.
 */
function incompleteFrame(id: string, model: string, message: string): Rec {
  return {
    id: id || `mv-incomplete-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [],
    error: { message, type: "api_error", code: "stream_interrupted" },
  };
}

// Buffered SSE reader: upstream chunks may split a `data:` line anywhere.
/** No `data:` line for this long means the upstream has stalled, not thought. */
const DEFAULT_STREAM_IDLE_MS = 300_000;

/**
 * Parse a millisecond budget, rejecting anything `Number()` would turn into NaN.
 *
 * `setTimeout(fn, NaN)` fires on the next tick, so a human-style value
 * ("300s", "5m") used to abort every healthy stream after ~1 ms with a bogus
 * "idle" error. An unparseable or non-positive value now falls back to the
 * default rather than disabling the stream.
 */
function millis(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const STREAM_IDLE_MS = millis(process.env.MV_STREAM_IDLE_MS, DEFAULT_STREAM_IDLE_MS);

/**
 * Comment cadence while a read is pending. A thinking model can be silent for
 * minutes, and an SSE connection with no bytes on it is what proxies and
 * client-side read timeouts kill best: the bytes are only a comment, so the
 * payload is untouched, but the socket stays provably alive.
 */
const DEFAULT_HEARTBEAT_MS = 10_000;
const HEARTBEAT_MS = millis(process.env.MV_HEARTBEAT_MS, DEFAULT_HEARTBEAT_MS);

/**
 * Total silence after which the stream is dead rather than slow. Distinct from
 * `STREAM_IDLE_MS` (the hard outer bound): a heartbeat is only a comment, so an
 * upstream that has produced nothing at all for this long has stalled, and
 * `stream-healing.md` L0 `stall-mid-stream` calls that a cut-before-done — the
 * turn is ended legally instead of holding the client open for five minutes.
 */
const DEFAULT_STREAM_STALL_MS = 90_000;
const STREAM_STALL_MS = millis(process.env.MV_STREAM_STALL_MS, DEFAULT_STREAM_STALL_MS);

/**
 * Resolve the read, or cancel it and throw once `ms` elapses with no bytes, or
 * as soon as `signal` aborts.
 *
 * The signal is raced here rather than only checked between iterations: a
 * thinking model can stay silent for minutes, and without the race a client
 * that hung up left the upstream request (and its billing) running until the
 * next byte arrived — measured: still open 8 s after the abort with a 300 s
 * idle budget.
 */
function idle<T>(
  read: Promise<T>,
  ms: number,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
  onHeartbeat?: () => void,
): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  // A silent upstream (a thinking model sits quiet for minutes) leaves the
  // client socket with no bytes either, and proxies and SDK read timeouts kill a
  // connection that emits nothing. `: ping` is a legal SSE comment: it never
  // merges into a `data:` payload, so it keeps the pipe warm without inventing a
  // chunk the client could mistake for output.
  //
  // Two bounds, because they answer different questions. With a heartbeat the
  // socket stays provably alive, so silence only ever means "the model is
  // thinking" and the generous outer bound (`ms`) applies — measured: a
  // 157k-token prompt can think for minutes without emitting a delta, and
  // killing that turn throws the work away. With no heartbeat nothing
  // distinguishes a slow model from a dead socket, so the stall budget is the
  // bound instead of holding a silent, unkeepalived request open.
  const beat = onHeartbeat ? setInterval(onHeartbeat, HEARTBEAT_MS) : undefined;
  const budget = beat ? ms : Math.min(ms, STREAM_STALL_MS);
  const stop = () => {
    clearTimeout(timer);
    clearInterval(beat);
    signal?.removeEventListener("abort", onAbort);
  };
  const onAbort = () => {
    stop();
    void reader.cancel().catch(() => undefined);
    reject(new Error("client disconnected"));
  };
  const timer = setTimeout(() => {
    stop();
    void reader.cancel().catch(() => undefined);
    reject(new Error(`upstream stream idle for ${Math.round(budget / 1000)}s`));
  }, budget);
  if (signal?.aborted) {
    onAbort();
    return promise;
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  read.then(
    (v) => { stop(); resolve(v); },
    (e) => { stop(); reject(e); },
  );
  return promise;
}

async function* sseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  onHeartbeat?: () => void,
): AsyncGenerator<Rec> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const take = (line: string): Rec | null | undefined => {
    if (!line.startsWith("data:")) return undefined;
    const data = line.slice(5).trim();
    if (data === "[DONE]") return null;
    try {
      return rec(JSON.parse(data)) ?? undefined;
    } catch {
      return undefined;
    }
  };
  while (true) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      return;
    }
    // An idle read with no bytes for STREAM_IDLE_MS is a dead stream: the
    // request-level 1 h timeout would otherwise pin the request (and the agent's
    // turn) indefinitely with no way to tell a hang from a slow model.
    const { done, value } = await idle(
      reader.read(),
      STREAM_IDLE_MS,
      reader,
      signal,
      onHeartbeat,
    );
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      const parsed = take(line);
      if (parsed === null) return;
      if (parsed) yield parsed;
    }
  }
  const tail = buf.trim();
  if (tail) {
    const parsed = take(tail);
    if (parsed) yield parsed;
  }
}

// ---------- upstream ----------

/** Mistral reports prefix-cache hits as `prompt_tokens_details.cached_tokens`. */
function cachedFrom(usage: Rec | undefined): number {
  const n = rec(usage?.prompt_tokens_details)?.cached_tokens;
  return typeof n === "number" ? n : 0;
}

function upstreamHeaders(stream: boolean, key: string): Record<string, string> {
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream" : "application/json",
    "User-Agent": userAgent(),
  };
}

/** Distinguishable outcomes: a transport failure is not an auth failure. */
type UpstreamResult =
  | { kind: "response"; res: Response }
  | { kind: "no-key" }
  | { kind: "auth-failed"; status: number }
  | { kind: "capacity"; retryAfter: string }
  | { kind: "transient"; status: number; body: string }
  | { kind: "network"; error: string };

/** Status of the most recent auth rejection, so the error can be accurate. */
let lastAuthStatus: number | undefined;

async function upstreamChat(
  body: Rec,
  stream: boolean,
  token?: string,
  disconnect?: AbortSignal,
): Promise<UpstreamResult> {
  // Nothing to authenticate with at all. Reporting this as `auth-failed` below
  // told the user to re-run /login and blamed a key that does not exist, while
  // the actual fix (supply one) was hidden in an unreachable branch.
  if (!configuredKeys(token).length) return { kind: "no-key" };
  const pool = keyPool(token).length;
  const attempts = Math.max(pool, 1) * (pool <= 1 ? MAX_ATTEMPTS : 1);
  let lastStatus = 0;
  let lastText = "";
  let networkError = "";
  let capacityLimited = false;
  let authFailed = false;
  let transient = false;
  for (let i = 0; i < attempts; i++) {
    const key = nextKey(token);
    if (!key) break;
    let res: Response;
    try {
      res = await fetch(`${UPSTREAM}/v1/chat/completions`, {
        method: "POST",
        headers: upstreamHeaders(stream, key),
        body: JSON.stringify(body),
        // The client's disconnect races the timeout: an abandoned request must
        // stop billing at upstream, not merely stop being interesting here.
        signal: disconnect
          ? AbortSignal.any([disconnect, AbortSignal.timeout(stream ? 60 * 60 * 1000 : 120_000)])
          : AbortSignal.timeout(stream ? 60 * 60 * 1000 : 120_000),
      });
    } catch (err) {
      // A client that hung up is not a transport failure of the key, and it
      // must not be retried against another key: the audience is gone.
      if (disconnect?.aborted) return { kind: "network", error: "client disconnected" };
      // DNS, refused connection, TLS, timeout: the key was never rejected, so
      // it must not be cooled down, and the caller must not be told to /login.
      networkError = err instanceof Error ? err.message : String(err);
      continue;
    }
    if (res.ok || !RETRY_STATUS.has(res.status)) return { kind: "response", res };
    lastStatus = res.status;
    lastText = (await res.text()).slice(0, 2048); // drain so the socket can be reused
    // Only an auth failure implicates the key. A 429 is throughput pressure
    // ("Not enough capacity available"): cooling the key for 10 minutes would
    // disable the whole provider over a transient blip, and with one key
    // configured it also produced a bogus "no Vibe key" error.
    if (res.status === 401 || res.status === 403) {
      lastAuthStatus = res.status;
      authFailed = true;
      cooldown.set(key, Date.now() + COOLDOWN_MS);
    } else if (res.status === 429) {
      capacityLimited = true;
    } else {
      // 5xx: an upstream fault, retried above, never attributable to the key.
      transient = true;
    }
  }
  if (networkError) return { kind: "network", error: networkError };
  if (!lastStatus) {
    // Every configured key is cooling down from an auth failure.
    return { kind: "auth-failed", status: lastAuthStatus ?? 401 };
  }
  if (capacityLimited && lastStatus === 429) return { kind: "capacity", retryAfter: "60" };
  if (authFailed) return { kind: "auth-failed", status: lastStatus };
  if (transient) return { kind: "transient", status: lastStatus, body: lastText };
  return { kind: "response", res: new Response(lastText, { status: lastStatus }) };
}

// ---------- model catalog ----------

const FALLBACK_MODELS = [
  { id: "mistral-large-4", context: 1048576, reasoning: true, vision: true, tools: true },
  { id: "mistral-medium", context: 262144, reasoning: true, vision: true, tools: true },
  { id: "glm-5.3", context: 1048576, reasoning: true, vision: false, tools: true },
  { id: "glm-5.3-flash", context: 1048576, reasoning: true, vision: true, tools: true },
  { id: "deepseek-v4.1-flash", context: 1048576, reasoning: true, vision: true, tools: true },
  { id: "codestral-latest", context: 256000, reasoning: false, vision: false, tools: true },
  { id: "ministral-14b-latest", context: 131072, reasoning: false, vision: false, tools: true },
  { id: "ministral-8b-latest", context: 131072, reasoning: false, vision: false, tools: true },
  { id: "ministral-3b-latest", context: 131072, reasoning: false, vision: false, tools: true },
];

/**
 * One listed model. Every field a consumer negotiates on is present: model
 * pickers read `name`/`context_length`/`max_completion_tokens`, routers read
 * `capabilities`, and parameter lists decide what the client may send.
 */
type CatalogModel = {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
  name: string;
  display_name: string;
  /** One sentence for pickers that render a subtitle next to the name. */
  description: string;
  root: string;
  parent: null;
  context_length: number;
  max_context_length: number;
  max_completion_tokens: number;
  /** Legacy alias kept for existing consumers; mirrors max_completion_tokens. */
  max_output_tokens: number;
  top_provider: { context_length: number; max_completion_tokens: number; is_moderated: boolean };
  architecture: { input_modalities: string[]; output_modalities: string[]; tokenizer: string | null; instruct_type: null };
  capabilities: {
    tools: boolean;
    vision: boolean;
    reasoning: boolean;
    streaming: boolean;
    json_mode: boolean;
    function_calling: boolean;
    parallel_tool_calls: boolean;
    /**
     * Upstream accepts `prefix: true` on a trailing assistant message, which
     * turns that message into a prefill the model continues.
     */
    prefill: boolean;
    /**
     * Upstream accepts a history whose last message is `assistant` at all.
     * Measured separately from `prefill`: the GLM/DeepSeek models tolerate the
     * shape but reject the field, and `mistral-large-4` rejects both.
     */
    assistant_last: boolean;
    /**
     * Upstream accepts `top_k` (measured 2026-12-12: the GLM rows only; every
     * other model answers 400 "top_k sampling is not enabled for this model").
     */
    top_k: boolean;
    /**
     * Upstream accepts `logprobs`/`top_logprobs` (measured 2026-12-12: the GLM
     * rows only; every other model answers 400 "Logprobs are not enabled for
     * this model").
     */
    logprobs: boolean;
  };
  supported_parameters: string[];
  /**
   * Always `null`: the Vibe plan sells a subscription allowance, not tokens, so
   * this gateway has no per-token rate to publish. Widening this to a rate
   * object means adding the sourcing path first — a hard-coded `"0"` is a lie
   * that every price-sorting picker reads as "free".
   */
  pricing: null;
  pricing_known: false;
  /**
   * `upstream` | `models.dev` | `override` | `free` | `unknown`. Only `unknown`
   * is reachable today; publishing anything else means implementing the
   * sourcing path in `pricing-passthrough.md` §1 first.
   */
  pricing_source: "unknown";
  per_request_limits: null;
};

let catalog: { models: CatalogModel[]; at: number } | null = null;

// Output ceilings measured on the live endpoint (2026-11-27):
// `mistral-large-4-0` enforces 262144 upstream ("supports at most 262144
// completion tokens"); the other four accept anything up to 2M, so these are
// conservative serving caps, not upstream limits.
const MEASURED_MAX_TOKENS: Record<string, number> = {
  "zai-glm-5-3": 131072,
  "zai-glm-5-3-flash": 131072,
  "deepseek-v4-1-flash-1017": 128000,
  "mistral-large-4-0": 262144,
  "mistral-medium-latest": 262144,
};

/**
 * Output budget for a model whose ceiling was never measured.
 *
 * Clamping to the real ceiling protects the turn; inventing a 2M ceiling for an
 * unknown id would forward an over-ask that upstream answers with a 400
 * mid-conversation. 8192 is the safe signalling value, not a serving limit.
 */
const DEFAULT_MAX_TOKENS = 8192;

/**
 * Stable release stamp for every row: 2026-01-01. A picker sorts on it, and
 * `Date.now()` would make the catalog document churn on every refresh.
 */
const MODEL_EPOCH = 1_767_225_600;

/** Output ceiling used for clamping and for `max_completion_tokens`. */
function outputLimit(model: unknown): number {
  const key = String(model ?? "");
  return MEASURED_MAX_TOKENS[wireModel(key)] ?? MEASURED_MAX_TOKENS[key] ?? DEFAULT_MAX_TOKENS;
}

/**
 * Human labels for the models served here. A picker renders `name`, so an id
 * with no entry shows as "glm-5.3" — readable, but not what a user picks from.
 * These are also routable as `model` values, because some clients copy the
 * display name instead of the id.
 */
const MODEL_NAMES: Record<string, string> = {
  "glm-5.3": "GLM 5.3 (Vibe)",
  "glm-5.3-flash": "GLM 5.3 Flash (Vibe)",
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash (Vibe)",
  "mistral-large-4": "Mistral Large 4 (Vibe)",
  "mistral-medium": "Mistral Medium (Vibe)",
};

/**
 * One-line subtitle per model, shown by pickers that render a description.
 * Older consumers ignore the field; the ones that render it get something
 * better than a repeated id.
 */
const MODEL_DESCRIPTIONS: Record<string, string> = {
  "glm-5.3": "Zhipu GLM 5.3 on the Vibe allowance. 1M context, reasoning and vision.",
  "glm-5.3-flash": "Fast GLM 5.3 variant for high-throughput turns on the Vibe allowance.",
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash: 1M context, cheap and quick for agent loops.",
  "mistral-large-4": "Mistral flagship. 1M context, 262144 output tokens, reasoning and vision.",
  "mistral-medium": "Mistral mid-tier. 256K context, balanced latency and quality.",
};

/**
 * Per-model wire capabilities measured against the live endpoint (2026-12-12).
 *
 * These are request-shape facts, not model marketing: `top_k` and
 * `logprobs`/`top_logprobs` answer 400 ("... is not enabled for this model") on
 * everything but the GLM rows, `prefill` marks the models that accept
 * `prefix: true` on a trailing assistant turn, and `assistant_last` marks the
 * models that accept such a turn at all. A rejected field costs a billed round
 * trip, so the gate drops it before the request leaves.
 */
const MODEL_CAPS: Record<
  string,
  { top_k: boolean; logprobs: boolean; prefill: boolean; assistant_last: boolean }
> = {
  "glm-5.3-flash": { top_k: true, logprobs: true, prefill: false, assistant_last: true },
  "glm-5.3": { top_k: true, logprobs: true, prefill: false, assistant_last: true },
  "deepseek-v4.1-flash": { top_k: false, logprobs: false, prefill: false, assistant_last: true },
  // Measured 2026-12-13: rejects both the `prefix` field and a trailing
  // assistant turn outright.
  "mistral-large-4": { top_k: false, logprobs: false, prefill: false, assistant_last: false },
  "mistral-medium": { top_k: false, logprobs: false, prefill: false, assistant_last: false },
  "codestral-latest": { top_k: false, logprobs: false, prefill: true, assistant_last: true },
  "ministral-14b-latest": { top_k: false, logprobs: false, prefill: true, assistant_last: true },
  "ministral-8b-latest": { top_k: false, logprobs: false, prefill: true, assistant_last: true },
  "ministral-3b-latest": { top_k: false, logprobs: false, prefill: true, assistant_last: true },
};

/** Measured capabilities for one catalog id, with safe defaults for unknowns. */
function measuredCaps(id: string): { top_k: boolean; logprobs: boolean; prefill: boolean; assistant_last: boolean } {
  return MODEL_CAPS[id] ?? { top_k: false, logprobs: false, prefill: false, assistant_last: true };
}

/**
 * Group key for deduplication: two ids that name the same weights share it.
 * Lowercased, provider prefix, `-latest` and a trailing date stripped, `.`/`_`
 * folded to `-`.
 */
function canonicalModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/^[^/]+\//, "")
    .replace(/-latest$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/[._]/g, "-");
}

/**
 * Is this id a chat model the completions endpoint will serve?
 *
 * The upstream `/v1/models` grant list is a catalog of everything the account
 * may call — embeddings, OCR, TTS, transcription, moderation — and only a
 * minority of it answers `/v1/chat/completions`. Listing all of it violates the
 * models contract: a picker offers `codestral-embed`, the user selects it, and
 * every turn fails 400. Anything not proven to be a chat model is withheld.
 *
 * FALLBACK_MODELS is the proven set; an upstream row is admitted when its id
 * or family matches one of them, or when nothing in its family is known to be
 * non-chat.
 */
const NON_CHAT_MARKERS = [
  "embed",
  "ocr",
  "-tts",
  "transcribe",
  "realtime",
  "-moderation",
  "-fim",
  "voxtral",
];

function isChatModel(id: string, caps?: Rec): boolean {
  // An explicit capability claim from upstream settles it.
  if (typeof caps?.completion_chat === "boolean") return caps.completion_chat;
  const lower = id.toLowerCase();
  // `voxtral-*` is speech in every spelling the catalog carries, so the family
  // marker is checked before the chat fallback.
  if (NON_CHAT_MARKERS.some((marker) => lower.includes(marker))) return false;
  if (FALLBACK_MODELS.some((m) => canonicalModelId(m.id) === canonicalModelId(id))) return true;
  // Unknown id in a family with no non-chat marker: admit it rather than hide a
  // model the account may be paying for.
  return true;
}

/** Parameter list derived from verified capabilities, sorted for stable ETags. */
function parameterList(caps: CatalogModel["capabilities"]): string[] {
  const base = ["max_tokens", "temperature", "top_p", "stop", "stream", "stream_options", "tools", "tool_choice"];
  if (caps.reasoning) base.push("reasoning", "reasoning_effort");
  if (caps.vision) base.push("image_url");
  if (caps.json_mode) base.push("response_format");
  // Advertise the sampling fields only where upstream accepts them: a client
  // that reads this list stops sending the ones that would 400.
  if (caps.top_k) base.push("top_k");
  if (caps.logprobs) base.push("logprobs", "top_logprobs");
  return base.sort();
}

function catalogEntry(
  id: string,
  meta: { context?: number; output?: number; caps?: Rec; name?: string } = {},
): CatalogModel {
  const fallback = FALLBACK_MODELS.find((m) => m.id === id);
  const context = meta.context ?? fallback?.context ?? 32768;
  const caps = meta.caps;
  const output = meta.output ?? MEASURED_MAX_TOKENS[wireModel(id)] ?? MEASURED_MAX_TOKENS[id] ?? DEFAULT_MAX_TOKENS;
  const asBool = (a: unknown, b: unknown, dflt: boolean) =>
    typeof a === "boolean" ? a : typeof b === "boolean" ? b : dflt;
  // Upstream names the field `function_calling`; expose both spellings so
  // consumers written against either shape keep working.
  const tools = asBool(caps?.function_calling, caps?.tools ?? fallback?.tools, true);
  const vision = asBool(caps?.vision, fallback?.vision, false);
  const reasoning = asBool(caps?.reasoning, fallback?.reasoning, false);
  const name = meta.name ?? MODEL_NAMES[id] ?? id;
  const description = MODEL_DESCRIPTIONS[id] ?? `${name} via Mistral Vibe`;
  // Measured request-shape facts win over whatever the upstream row claims: a
  // model that answers 400 for `top_k` must never be listed as accepting it.
  const wireCaps = measuredCaps(id);
  const capabilities = {
    tools,
    vision,
    reasoning,
    streaming: true,
    json_mode: true,
    function_calling: tools,
    // Mistral serves parallel tool calls; an explicit upstream `false` wins.
    parallel_tool_calls: asBool(caps?.parallel_tool_calls, undefined, true),
    prefill: wireCaps.prefill,
    assistant_last: wireCaps.assistant_last,
    top_k: wireCaps.top_k,
    logprobs: wireCaps.logprobs,
  };
  return {
    id,
    object: "model",
    created: MODEL_EPOCH,
    owned_by: "mistral",
    name,
    display_name: name,
    description,
    root: id,
    parent: null,
    context_length: context,
    max_context_length: context,
    max_completion_tokens: output,
    max_output_tokens: output,
    top_provider: { context_length: context, max_completion_tokens: output, is_moderated: false },
    architecture: {
      input_modalities: vision ? ["text", "image"] : ["text"],
      output_modalities: ["text"],
      tokenizer: null,
      instruct_type: null,
    },
    capabilities,
    supported_parameters: parameterList(capabilities),
    // The Vibe plan sells an allowance, not tokens, so there is no per-token
    // rate to publish. `null` + `unknown` stops price-sorting pickers from
    // reading a fabricated "0" as "this model is free".
    pricing: null,
    pricing_known: false,
    pricing_source: "unknown",
    per_request_limits: null,
  };
}

/**
 * Catalog keyed by every id that may be sent as `model`: the listed id, its
 * wire id, and its display name. Aliases resolve here; only listed ids are
 * returned by `/v1/models`.
 */
let routing: Map<string, CatalogModel> | null = null;

/**
 * Resolvable id → row: the listed id, its wire id, and its display name.
 * Aliases resolve here; only listed ids are returned by `/v1/models`.
 */
function buildRouting(models: CatalogModel[]): Map<string, CatalogModel> {
  const map = new Map<string, CatalogModel>();
  // Ids and wire ids claim a key first; a display name may only fill a key no
  // id took. Upstream labels both `mistral-large-4` and `mistral-large-latest`
  // with the display name "mistral-large-4", so a name that overwrote an id
  // sent `/v1/models/mistral-large-4` to the -latest row (8192 output, not
  // 262144) and every client clamped against the wrong ceiling.
  for (const row of models) {
    map.set(row.id.toLowerCase(), row);
    map.set(wireModel(row.id).toLowerCase(), row);
  }
  for (const row of models) {
    const name = row.name.toLowerCase();
    if (!map.has(name)) map.set(name, row);
  }
  return map;
}

/** Resolve any accepted `model` value to its listed row. */
function resolveModel(model: unknown): CatalogModel | undefined {
  const key = String(model ?? "").toLowerCase();
  return routing?.get(key) ?? routing?.get(wireModel(key).toLowerCase());
}

/** Measured request-shape capabilities for a catalog id, or undefined. */
function capsFor(catalogId: string | undefined) {
  if (catalogId === undefined) return undefined;
  return Object.hasOwn(MODEL_CAPS, catalogId) ? MODEL_CAPS[catalogId] : undefined;
}

/**
 * Client-facing catalog id for any accepted spelling of a model: listed id,
 * wire id, aliased upstream slug, or display name.
 *
 * The gate needs a catalog id, never an upstream slug, so every spelling
 * collapses here first. Returns undefined for unknown ids.
 */
export function resolveCatalogId(asked: unknown): string | undefined {
  if (typeof asked !== "string" || asked === "") return undefined;
  if (Object.hasOwn(MODEL_CAPS, asked)) return asked;
  if (Object.hasOwn(WIRE_MODELS, asked)) return asked;
  // An aliased upstream slug names its model's catalog id.
  if (Object.hasOwn(WIRE_ALIASES, asked)) return WIRE_ALIASES[asked];
  for (const [id, wire] of Object.entries(WIRE_MODELS)) if (wire === asked) return id;
  // A row the live catalog listed but the static tables do not know.
  const row = routing?.get(asked.toLowerCase());
  if (row) return row.id;
  const lower = asked.toLowerCase();
  for (const [id, name] of Object.entries(MODEL_NAMES)) {
    if (name.toLowerCase() === lower) return id;
  }
  return undefined;
}

/** The deepest `top_logprobs` upstream accepts: 21+ answers 500, not 400. */
export const TOP_LOGPROBS_CAP = 20;

/**
 * Models measured to reject `n > 1` upstream with a billed 400 ("Max allowed:
 * 1"), verified 2026-12-13. GLM rows, mistral-large-4 and codestral accept
 * n > 1; mistral-medium is unprobed and treated as single-choice until measured.
 */
const SINGLE_CHOICE_ONLY: Record<string, true> = {
  "deepseek-v4.1-flash": true,
  "mistral-medium": true,
};

/** Does the model accept `n > 1` upstream? */
export function supportsMultiChoice(catalogId: string | undefined): boolean {
  return catalogId !== undefined && !Object.hasOwn(SINGLE_CHOICE_ONLY, catalogId);
}

/**
 * Drop the sampling fields the resolved model does not accept, and clamp the
 * ones it accepts to a shape upstream answers 200 for.
 *
 * Membership in the OpenAI-wire allowlist is not enough: `top_k` and
 * `logprobs`/`top_logprobs` answer 400 on every model but the GLM rows, and a
 * rejected field costs a billed round trip. `top_logprobs` is also only legal
 * beside a truthy `logprobs` ("Cannot specify 'top_logprobs' without
 * 'logprobs'") and is capped at the depth upstream still serves. `n > 1` is a
 * 400 on the single-choice rows, so it collapses to one choice instead of
 * billing a rejected request. Mutates `body` in place, like the other request
 * rewrites.
 */
export function gateSamplingFields(body: Rec, catalogId: string | undefined): void {
  const caps = capsFor(catalogId);
  if (!caps?.top_k) delete body.top_k;
  if (!caps?.logprobs) {
    delete body.logprobs;
    delete body.top_logprobs;
  } else if (!body.logprobs) {
    delete body.top_logprobs;
  } else if (body.top_logprobs !== undefined) {
    const depth = Number(body.top_logprobs);
    body.top_logprobs = Number.isFinite(depth) ? Math.max(0, Math.min(TOP_LOGPROBS_CAP, Math.floor(depth))) : 0;
  }
  if (!supportsMultiChoice(catalogId) && body.n !== undefined) {
    const n = Number(body.n);
    // Non-numeric is a 400 on its own; one choice is the only shape these
    // models accept, so it is also the safe replacement for garbage.
    if (!Number.isFinite(n) || n > 1) body.n = 1;
  }
}

/**
 * Upstream slugs only a paid (Vibe Pro) key is granted. Measured 2026-12-11:
 * a free key's /v1/models lists 51 slugs, a paid key's 63, and the twelve extra
 * ids are exactly these families. Their presence is the only tier evidence
 * upstream publishes.
 */
export const PAID_ONLY_SLUGS: readonly string[] = [
  "zai-glm-5-3-flash",
  "zai-glm-5-3",
  "deepseek-v4-1-flash-1017",
  "mistral-large-4-0",
];

/** The plan a key is on, as far as a granted-slug list can prove it. */
export type Tier = "free" | "paid";

/**
 * The plan one granted-slug list proves, or undefined when the probe failed.
 *
 * Any paid-only slug means paid. A list with none of them means free, but ONLY
 * when the list is non-empty: an empty or unrelated list is a mapping problem,
 * not a free tier, and the caller serves the full catalog instead.
 */
export function tierFromGrants(granted: Set<string> | null): Tier | undefined {
  if (granted === null) return undefined;
  for (const slug of PAID_ONLY_SLUGS) if (granted.has(slug)) return "paid";
  return granted.size > 0 ? "free" : undefined;
}

/**
 * Catalog ids a free key may use even though its granted-slug list omits them.
 *
 * `glm-5.3-flash` is the free tier's flagship: a free key is refused the paid
 * `zai-glm-5-3-flash` slug with tier_not_allowed and served only under
 * `zai-glm-5-3-flash-vibe-free`, and upstream's /v1/models lists neither form.
 * The grant probe therefore cannot see it, but the key is genuinely entitled to
 * the model, so it is listed for the free tier by contract.
 *
 * `mistral-medium` IS in the free grant list and is listed anyway: a free key
 * reaches it (metered against the vibe budget), and its `-latest` wire slug is
 * not always what the grant list spells.
 */
export const FREE_TIER_EXTRAS: readonly string[] = ["glm-5.3-flash", "mistral-medium"];

/**
 * Alternate upstream slugs for one catalog model, tried in order when upstream
 * refuses the primary slug with `tier_not_allowed`.
 *
 * Measured 2026-12-11: `glm-5.3-flash` reaches a free-tier key only under
 * `zai-glm-5-3-flash-vibe-free`; the plain `zai-glm-5-3-flash` answers 403
 * tier_not_allowed. A paid key accepts both. Upstream's /v1/models lists
 * NEITHER slug on either tier, so a grant probe can never prove entitlement —
 * the alias is also accepted on input and collapses to the one listed row.
 */
export const WIRE_FALLBACKS: Record<string, string[]> = {
  "glm-5.3-flash": ["zai-glm-5-3-flash-vibe-free"],
};

/**
 * The upstream slugs a free key is granted, or null when the probe failed.
 *
 * Null alone means "unknown": an empty Set is a valid, empty grant list. Any
 * transport, status or shape failure returns null so the caller falls back to
 * the full catalog rather than hiding models a paying key is entitled to.
 */
export async function fetchGrantedModels(key: string): Promise<Set<string> | null> {
  let res: Response;
  try {
    res = await fetch(`${UPSTREAM}/v1/models`, {
      method: "GET",
      headers: upstreamHeaders(false, key),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  const data = rec(body)?.data;
  if (!Array.isArray(data)) return null;
  const ids = new Set<string>();
  for (const entry of data) {
    const row = rec(entry);
    const id = typeof entry === "string" ? entry : typeof row?.id === "string" ? row.id : undefined;
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Granted slugs per key fingerprint, cached beside the catalog so a catalog
 * cache hit does not re-probe. Bounded: a long-lived daemon sees a handful of
 * keys, never one entry per request.
 */
const grantsCache = new Map<string, { granted: Set<string> | null; at: number }>();
const GRANTS_CACHE_MAX = 32;

async function grantsFor(key: string | undefined): Promise<Set<string> | null> {
  if (!key) return null;
  const fp = fingerprint(key);
  const hit = grantsCache.get(fp);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.granted;
  const granted = await fetchGrantedModels(key);
  if (grantsCache.size >= GRANTS_CACHE_MAX) grantsCache.clear();
  grantsCache.set(fp, { granted, at: Date.now() });
  return granted;
}

/**
 * The rows one key may see. A free key gets only the models its grant list
 * proves plus the contract extras; a paid key, an unknown tier and a failed
 * probe all get the full catalog — hiding a model a customer paid for is worse
 * than listing one upstream would refuse.
 */
function listedForTier(models: CatalogModel[], granted: Set<string> | null): CatalogModel[] {
  if (tierFromGrants(granted) !== "free" || granted === null) return models;
  const rows = models.filter((row) => {
    if (FREE_TIER_EXTRAS.includes(row.id)) return true;
    if (granted.has(wireModel(row.id))) return true;
    return (WIRE_FALLBACKS[row.id] ?? []).some((slug) => granted.has(slug));
  });
  // A contract extra can be absent from the upstream list entirely:
  // `glm-5.3-flash` is served only under its -vibe-free deployment slug, which
  // /v1/models never lists on either tier. Synthesize those rows from the
  // static catalog, or a free key would not see the model it is entitled to.
  const seen = new Set(rows.map((row) => canonicalModelId(row.id)));
  for (const id of FREE_TIER_EXTRAS) {
    if (seen.has(canonicalModelId(id))) continue;
    if (!Object.hasOwn(MODEL_CAPS, id)) continue;
    rows.push(catalogEntry(id, { context: FALLBACK_MODELS.find((m) => m.id === id)?.context }));
  }
  // An empty result means the grant list and the catalog disagree, not that the
  // key has no models: an empty picker is unusable, so keep the full list.
  return rows;
}


async function loadCatalog(token?: string): Promise<CatalogModel[]> {
  // The tier filter is per key, so it runs on the way out even when the row
  // list itself came from the shared cache.
  if (catalog && Date.now() - catalog.at < CATALOG_TTL_MS) {
    routing ??= buildRouting(catalog.models);
    return listedForTier(catalog.models, await grantsFor(nextKey(token)));
  }
  let models: CatalogModel[] | null = null;
  const key = nextKey(token);
  // /v1/models carries max_context_length and capabilities; model-catalog only
  // lists ids, so it is the second choice.
  for (const path of ["/v1/models?surface=vibe-code", "/v1/model-catalog?surface=vibe-code"]) {
    if (!key) break;
    try {
      const res = await fetch(`${UPSTREAM}${path}`, {
        headers: upstreamHeaders(false, key),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const arr: unknown[] = Array.isArray(data) ? data : ((rec(data)?.data ?? rec(data)?.models ?? []) as unknown[]);
      // One row per model: upstream may list snapshot and alias ids for the
      // same weights, and a picker that shows three entries for one model gets
      // the context limit wrong on two of them.
      const deduped = new Map<string, CatalogModel>();
      for (const m of arr) {
        const entry = rec(m);
        const rawId = typeof m === "string" ? m : typeof entry?.id === "string" ? entry.id : undefined;
        if (!rawId) continue;
        const id = friendlyId(rawId);
        const context = typeof entry?.max_context_length === "number" ? entry.max_context_length : undefined;
        const output =
          typeof entry?.max_output_tokens === "number"
            ? entry.max_output_tokens
            : typeof entry?.max_completion_tokens === "number"
              ? entry.max_completion_tokens
              : undefined;
        const name = typeof entry?.name === "string" && entry.name ? entry.name : undefined;
        // Only chat models belong in a list whose ids the chat endpoint must
        // accept; embedding/OCR/TTS/transcription rows answer 400 there.
        if (!isChatModel(id, rec(entry?.capabilities))) continue;
        const row = catalogEntry(id, { context, output, caps: rec(entry?.capabilities), name });
        // Group by the catalog identity, not the raw id. Upstream lists
        // `mistral-large-4`, `mistral-large-4-0` and `mistral-large-latest`
        // under one display name; friendlyId folds the wire spellings onto the
        // catalog id, so all three canonicalize together and the picker shows
        // one entry instead of three with different output limits.
        const canon = canonicalModelId(Object.hasOwn(MODEL_NAMES, row.id) ? row.id : friendlyId(row.id));
        const prior = deduped.get(canon);
        // A row whose id is the catalog name wins over a snapshot alias: it is
        // the one the picker lists and the one the output ceiling is measured
        // against.
        if (!prior || (!Object.hasOwn(MODEL_NAMES, prior.id) && Object.hasOwn(MODEL_NAMES, row.id))) {
          deduped.set(canon, row);
        }
      }
      const mapped = [...deduped.values()];
      if (mapped.length) {
        models = mapped;
        break;
      }
    } catch {
      /* try the next catalog shape */
    }
  }
  // A keyless load must not be cached: the bind warms the catalog immediately,
  // often before /login, and a 10-minute cache of FALLBACK_MODELS would then
  // hide every real model (63 upstream) for the first logged-in client.
  const resolved = models?.length ? models : FALLBACK_MODELS.map((m) => catalogEntry(m.id, { context: m.context }));
  routing = buildRouting(resolved);
  // Tier filtering needs a real key; a keyless warm-up lists everything and
  // caches nothing, so a later logged-in client still sees its own tier.
  if (!models?.length) return resolved;
  catalog = { models: resolved, at: Date.now() };
  return listedForTier(resolved, await grantsFor(key));
}

// ---------- budget (/api/state) ----------

let budgetCache: { data: unknown; at: number } | null = null;

async function loadBudget(token?: string): Promise<unknown> {
  if (budgetCache && Date.now() - budgetCache.at < BUDGET_TTL_MS) return budgetCache.data;
  const key = nextKey(token);
  if (!key) return budgetCache?.data ?? null;
  try {
    const res = await fetch(`${UPSTREAM}/v1/billing/budget`, {
      headers: upstreamHeaders(false, key),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return budgetCache?.data ?? null;
    budgetCache = { data: await res.json(), at: Date.now() };
    return budgetCache.data;
  } catch {
    return budgetCache?.data ?? null;
  }
}

// ---------- HTTP surface ----------

const stats = {
  startedAt: Date.now(),
  total: 0,
  errors: 0,
  tokensIn: 0,
  tokensOut: 0,
  tokensCached: 0,
  reasoningOut: 0,
  // Turns whose whole output budget went to reasoning and were retried.
  reasoningRetries: 0,
  // Streams where the client sent `stream_options.include_usage` and upstream
  // never produced a usage chunk. Counted, never papered over with zeros: the
  // count is the only honest signal that an upstream dropped accounting.
  usageMissing: 0,
};

// Loopback origins a local UI may legitimately use; everything else driving a
// browser is rejected. Native clients send no Origin header at all.
const ALLOWED_ORIGINS = new Set([
  "http://127.0.0.1:8788",
  "http://localhost:8788",
]);

/**
 * Hostnames this loopback server answers to. A request naming anything else is
 * a rebinding attempt, not a local client: the socket is bound to 127.0.0.1, so
 * only the Host header can claim a third-party name.
 */
const LOOPBACK_HOSTS: Record<string, true> = { "127.0.0.1": true, localhost: true, "[::1]": true, "::1": true };

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : header;
  return token && token !== "local" ? token : undefined;
}

const MAX_DRAIN_BYTES = 64 * 1024 * 1024;

/** Bounds the recovery walk: no model has more than five wire levels. */
const MAX_EFFORT_STEPS = 5;

/**
 * Read the request body, bounding memory. An oversized body is still *drained*
 * (up to a hard cap) so the response can be written before the request stream
 * ends: returning mid-iteration destroys the socket, which turned a clean 413
 * into an aborted connection for every pipelined request behind it.
 */
async function readBody(req: IncomingMessage): Promise<{ text: string } | { tooLarge: true }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  let drained = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    if (tooLarge) {
      drained += buf.length;
      if (drained > MAX_DRAIN_BYTES) break;
      continue;
    }
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0; // release what we buffered
      continue;
    }
    chunks.push(buf);
  }
  return tooLarge ? { tooLarge: true } : { text: Buffer.concat(chunks).toString("utf8") };
}

/**
 * Non-reversible-ish label for a key: enough to tell keys apart in a list,
 * useless if the endpoint output leaks. Never return the key itself.
 */
function fingerprint(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  const hex = (hash >>> 0).toString(16).padStart(8, "0");
  return `${key.slice(0, 6)}…${hex}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, message: string, extra: Rec = {}): void {
  sendJson(res, status, { error: { message, type: "invalid_request_error", code: String(status), ...extra } });
}

async function handleCompletions(req: IncomingMessage, res: ServerResponse, token?: string): Promise<void> {
  const read = await readBody(req);
  if ("tooLarge" in read) {
    // The body was drained, so the client can still read this response; closing
    // stops it reusing a connection whose request was never parsed.
    res.setHeader("Connection", "close");
    return sendError(res, 413, "request body too large");
  }
  let body: Rec;
  try {
    body = normalizeBody(rec(JSON.parse(read.text)) ?? {});
  } catch (err) {
    // A refusal this server decided (service_tier) must read as the client's
    // error, not as "invalid JSON body".
    if (err instanceof LocalRefusal) return sendError(res, 400, err.message);
    return sendError(res, 400, "invalid JSON body");
  }
  const stream = body.stream === true;
  stats.total++;

  // A client that hangs up mid-turn must stop billing upstream. This one
  // controller covers both shapes: `upstreamChat` races it against the request
  // timeout, and the stream path hands it to the SSE reader. The non-stream
  // path used to carry no signal at all, so an abandoned request kept running
  // upstream (measured: still open 8 s after the abort).
  const disconnect = new AbortController();
  res.once("close", () => disconnect.abort());

  const result = await upstreamChat(body, stream, token, disconnect.signal);
  if (disconnect.signal.aborted) return;
  if (result.kind === "no-key") {
    stats.errors++;
    return sendError(res, 401, "no Vibe key: run /login, set MISTRAL_VIBE_KEY, or write ~/.mistral-vibe/keys.json");
  }
  if (result.kind === "auth-failed") {
    stats.errors++;
    return sendError(res, result.status, "the configured Vibe key was rejected by Mistral (401/403); re-run /login or fix MISTRAL_VIBE_KEY");
  }
  if (result.kind === "transient") {
    stats.errors++;
    logUpstreamError(result.status, String(body.model ?? ""), body.reasoning_effort, result.body);
    return sendError(res, result.status, "Mistral returned a temporary error; retry shortly", { upstream_body: result.body });
  }
  if (result.kind === "capacity") {
    stats.errors++;
    res.setHeader("Retry-After", result.retryAfter);
    return sendError(res, 429, "Mistral has no capacity for this model right now; the key was not disabled — retry shortly");
  }
  if (result.kind === "network") {
    stats.errors++;
    return sendError(res, 502, `could not reach Mistral (${UPSTREAM}): ${result.error}`);
  }
  const upstream = result.res;
  if (!upstream.ok) {
    stats.errors++;
    const text = (await upstream.text()).slice(0, 2048);
    logUpstreamError(upstream.status, String(body.model ?? ""), body.reasoning_effort, text);
    return sendError(res, upstream.status, "upstream error", {
      upstream_status: upstream.status,
      upstream_body: text,
    });
  }

  // An upstream that ignores `stream` answers a complete JSON completion. The
  // SSE reader would find no `data:` lines and the client would get an empty
  // stream with no text at all, so detect it and convert to SSE.
  const contentType = upstream.headers.get("content-type") ?? "";
  if (stream && !contentType.includes("event-stream")) {
    const raw = await upstream.text().catch(() => "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return sendError(res, 502, "upstream returned a non-JSON body", { upstream_body: raw.slice(0, 512) });
    }
    const data = rec(normalizeResponse(parsed));
    if (!data) return sendError(res, 502, "upstream returned a non-object body", { upstream_body: raw.slice(0, 512) });
    const usage = rec(data.usage);
    stats.tokensIn += typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : 0;
    stats.tokensOut += typeof usage?.completion_tokens === "number" ? usage.completion_tokens : 0;
    stats.tokensCached += cachedFrom(usage);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    // Re-emit the finished completion as one chunk plus a dedicated finish chunk.
    const choices = Array.isArray(data.choices) ? data.choices : [];
    for (const c of choices) {
      const choice = rec(c);
      if (!choice) continue;
      const message = rec(choice.message);
      const delta: Rec = { role: "assistant", content: message?.content ?? "" };
      if (message?.reasoning_content) delta.reasoning_content = message.reasoning_content;
      if (message?.tool_calls) delta.tool_calls = message.tool_calls;
      const { usage: _ignored, ...rest } = data;
      res.write(`data: ${sseJson({ ...rest, object: "chat.completion.chunk", choices: [{ index: choice.index ?? 0, delta, finish_reason: null }] })}\n\n`);
      // The finish frame carries no usage: accounting goes out as its own
      // `choices: []` chunk below, and only when the client asked for it.
      res.write(`data: ${sseJson({ ...rest, object: "chat.completion.chunk", choices: [{ index: choice.index ?? 0, delta: {}, finish_reason: choice.finish_reason ?? "stop" }] })}\n\n`);
    }
    if (rec(body.stream_options)?.include_usage === true && usage) {
      const { usage: _ignored, ...rest } = data;
      res.write(`data: ${sseJson({ ...rest, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  if (!stream) {
    // A 200 that is not a JSON object (array, null, string, HTML) is an upstream
    // fault: answering `{}` would look like an empty completion to the client.
    const read = async (r: Response): Promise<{ data?: Rec; error?: { status: number; message: string; extra?: Rec } }> => {
      const raw = await r.text().catch(() => "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { error: { status: 502, message: "upstream returned a non-JSON body", extra: { upstream_body: raw.slice(0, 512) } } };
      }
      if (!rec(parsed)) {
        return { error: { status: 502, message: "upstream returned a non-object body", extra: { upstream_body: raw.slice(0, 512) } } };
      }
      const data = rec(normalizeResponse(parsed));
      const usage = rec(data?.usage);
      stats.tokensIn += typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : 0;
      stats.tokensOut += typeof usage?.completion_tokens === "number" ? usage.completion_tokens : 0;
      stats.tokensCached += cachedFrom(usage);
      const reasoningTokens = rec(usage?.completion_tokens_details)?.reasoning_tokens;
      if (typeof reasoningTokens === "number") stats.reasoningOut += reasoningTokens;
      return { data };
    };
    // Visible answer length. Mistral returns reasoning as a `thinking` part
    // alongside the text, so counting array entries reported a thinking-only
    // body as non-empty: measured 3 of 6 runs at effort=max returned
    // `content:[{type:"thinking"}]` with `finish_reason:"length"`, and the
    // client got `""` with a 200 instead of the starved-turn recovery.
    const contentOf = (data: Rec): number => {
      const message = rec(rec(Array.isArray(data.choices) ? data.choices[0] : undefined)?.message);
      const content = message?.content;
      if (typeof content === "string") return content.length;
      if (!Array.isArray(content)) return 0;
      return content
        .filter((p) => rec(p)?.type === "text")
        .reduce((n, p) => n + String(rec(p)?.text ?? "").length, 0);
    };
    // A `length` finish with no visible text: the whole budget went to reasoning.
    const starved = (data: Rec): boolean =>
      rec(Array.isArray(data.choices) ? data.choices[0] : undefined)?.finish_reason === "length" && contentOf(data) === 0;
    /** A tool call whose arguments are not complete JSON was cut off mid-value. */
    const truncatedCall = (data: Rec): { index: number; args: string } | undefined => {
      const message = rec(rec(Array.isArray(data.choices) ? data.choices[0] : undefined)?.message);
      const calls = message?.tool_calls;
      if (!Array.isArray(calls)) return undefined;
      for (const [index, raw] of calls.entries()) {
        const args = rec(rec(raw)?.function)?.arguments;
        if (typeof args === "string" && args.trim() !== "" && !isCompleteJson(args)) return { index, args };
      }
      return undefined;
    };

    let outcome = await read(upstream);
    let effort = body.reasoning_effort;
    // Non-stream turns starve exactly like streamed ones; the same walk applies.
    for (let i = 0; i < MAX_EFFORT_STEPS && outcome.data && starved(outcome.data); i++) {
      const lowered = nextLowerEffort(body.model, effort);
      if (lowered === undefined) break;
      effort = lowered;
      stats.reasoningRetries++;
      const retry = await upstreamChat({ ...body, reasoning_effort: lowered }, false, token);
      if (retry.kind !== "response" || !retry.res.ok) break;
      outcome = await read(retry.res);
    }
    if (outcome.error) {
      stats.errors++;
      return sendError(res, outcome.error.status, outcome.error.message, outcome.error.extra);
    }
    if (outcome.data && starved(outcome.data)) {
      stats.errors++;
      return sendError(
        res,
        502,
        "the model exhausted max_tokens on reasoning before writing any answer; lower the thinking level",
      );
    }
    // Same silent truncation as the stream path: `finish_reason` is
    // "tool_calls", so nothing above notices, and the agent would receive
    // arguments that are not valid JSON.
    const broken = outcome.data ? truncatedCall(outcome.data) : undefined;
    if (broken) {
      stats.errors++;
      return sendError(
        res,
        502,
        `tool call ${broken.index} was cut off by max_tokens after ${broken.args.length} characters of arguments; ask for a smaller edit or raise max_tokens`,
        { code: "truncated_tool_call" },
      );
    }
    return sendJson(res, 200, outcome.data ?? {});
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": "*",
  });
  // When the client disconnects mid-stream, stop pulling from upstream: the
  // tokens are already paid for, but nothing should keep reading a dead socket.
  // `disconnect` is the same controller the fetch above raced, so there is one
  // notion of "the audience is gone" for both shapes.
  const abort = disconnect;

  /**
   * SSE comment keep-alive. A thinking model can sit silent for minutes, and
   * both intermediaries and SDK clients drop a connection that emits nothing.
   * `: ping` is a legal comment: it never merges into a `data:` payload, so it
   * keeps the pipe warm without inventing a chunk the client could mistake for
   * output.
   */
  const heartbeat = () => {
    if (!res.writableEnded && !abort.signal.aborted) res.write(": ping\n\n");
  };

  // `stream_options.include_usage` is the client asking for accounting. It is
  // read here because it changes what *not* sending means: a client that asked
  // and got nothing has an upstream defect worth counting, while a client that
  // never asked is simply not entitled to a usage chunk.
  const includeUsage = rec(body.stream_options)?.include_usage === true;

  // One role frame for the whole turn, not one per attempt: a retry opens a new
  // upstream stream but the client is still reading the same assistant message,
  // so a second `delta.role` would make its SDK start the message over.
  const streamShape: StreamShape = { roleSent: false };
  // The last completion `id` upstream used, across attempts, so the trailing
  // usage chunk and the error frame belong to the same completion the client is
  // assembling.
  let lastStreamId = "";

  /**
   * Stream one upstream attempt, holding back only the finish chunk.
   *
   * Reasoning deltas must reach the client immediately: a thinking model emits
   * them for minutes before the first character of the answer, and withholding
   * them would show an empty screen that looks exactly like a hang. The
   * terminal `finish_reason` chunk is the one thing worth holding — a starved
   * turn is only recognisable at the end, and a retry is invisible to the client
   * as long as no finish has been sent yet.
   */
  const attempt = async (
    b: Rec,
    prefetched?: Response,
  ): Promise<{ starved: boolean; retryable?: boolean; failure?: string; body?: ReadableStream<Uint8Array> | null; truncatedCall?: { index: number; args: string } }> => {
    // The first attempt reuses the response already fetched for the status
    // checks above. Re-issuing it would bill the same prompt twice.
    const result = prefetched ? ({ kind: "response", res: prefetched } as const) : await upstreamChat(b, true, token);
    if (result.kind !== "response") {
      return { starved: false, retryable: false, failure: result.kind === "no-key" ? "no Vibe key configured" : `upstream ${result.kind}` };
    }
    if (!result.res.ok) return { starved: false, retryable: false, failure: `upstream HTTP ${result.res.status}` };
    const body = result.res.body as ReadableStream<Uint8Array> | null;
    if (!body) return { starved: false, retryable: false, failure: "upstream sent no body" };

    let sawFinish = false;
    let cutOff = false;
    // Text the client has already been shown. Tool-call deltas are held, not
    // shown, so they no longer pin a turn to its first attempt; text does,
    // because a retry after visible text would duplicate it.
    let payload = 0;
    // Per tool-call index, so a truncated arguments string can be detected.
    const toolArgs = new Map<number, string>();
    // Upstream's accounting, whatever frame it rode in on. `normalizeStreamChunk`
    // strips `usage` from every payload and finish frame, so it is captured here
    // and emitted once, after the finish, as a `choices: []` chunk — and only
    // when the client asked for it. A client that never asked is not entitled to
    // a usage chunk; a client that asked and got none is counted, not handed
    // invented zeros (bible §0.6: healing never fabricates data).
    let capturedUsage: Rec | undefined;
    let failure: string | undefined;
    const held: Rec[] = [];
    try {
      for await (const evt of sseEvents(body, abort.signal, heartbeat)) {
        if (typeof evt.id === "string" && evt.id !== "") lastStreamId = evt.id;
        const usage = rec(evt.usage);
        if (usage) {
          capturedUsage = usage;
          stats.tokensIn += typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
          stats.tokensOut += typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
          stats.tokensCached += cachedFrom(usage);
          const reasoningTokens = rec(usage.completion_tokens_details)?.reasoning_tokens;
          if (typeof reasoningTokens === "number") stats.reasoningOut += reasoningTokens;
        }
        const choices = Array.isArray(evt.choices) ? evt.choices : [];
        // A usage-only chunk (`choices: []`) is upstream's final accounting. The
        // finish chunk is held until the end of the attempt, so writing usage
        // here would put it on the wire *before* the finish regardless of the
        // order upstream used; it was captured above and is emitted after.
        // Nothing else about such a frame is worth forwarding: a `choices: []`
        // chunk with no usage is only the usage chunk's shape, and the only one
        // this server emits is the gated one at the end of the attempt.
        if (Array.isArray(evt.choices) && evt.choices.length === 0) continue;
        for (const c of choices) {
          const choice = rec(c);
          if (!choice?.finish_reason) continue;
          sawFinish = true;
          cutOff = choice.finish_reason === "length";
        }
        for (const out of normalizeStreamChunk(evt, streamShape)) {
          const o = rec(out);
          const first = Array.isArray(o?.choices) ? rec((o!.choices as unknown[])[0]) : undefined;
          const dd = rec(first?.delta);
          const text = typeof dd?.content === "string" ? dd.content : "";
          if (text.length) payload += text.length;
          // Accumulate `arguments` per index for the truncation check below.
          if (Array.isArray(dd?.tool_calls)) {
            for (const raw of dd.tool_calls) {
              const tc = rec(raw);
              if (!tc) continue;
              const index = typeof tc.index === "number" ? tc.index : 0;
              const frag = rec(tc.function)?.arguments;
              toolArgs.set(index, (toolArgs.get(index) ?? "") + (typeof frag === "string" ? frag : ""));
              // Buffered below, not shown: no payload.
            }
          }
          // Tool-call deltas are buffered, never streamed live. The client can
          // only act on a call once its finish chunk arrives, so nothing is lost
          // by holding them — and holding them is what makes a truncated call
          // recoverable: if the arguments land incomplete (GLM burns its output
          // budget on reasoning and reports `finish_reason: "tool_calls"` with
          // arguments ending mid-string), the client has seen nothing from this
          // attempt and a silent retry at a lower effort is invisible.
          if (first?.finish_reason || Array.isArray(dd?.tool_calls)) held.push(o!);
          else res.write(`data: ${sseJson(out)}\n\n`);
        }
      }
    } catch (err) {
      // A mid-stream transport fault (connection reset, idle timeout) used to be
      // swallowed: `[DONE]` was written and the client accepted a half answer as
      // complete. Report it instead, so the agent retries rather than presenting
      // a truncated reply as final.
      failure = err instanceof Error ? err.message : String(err);
    } finally {
      if (abort.signal.aborted) void body.cancel().catch(() => undefined);
    }

    // Repair before classifying. A call whose `arguments` are cut mid-string is
    // often still a valid prefix — the ladder closes what the budget left open,
    // which turns a discarded turn into a usable one. Only a call the ladder has
    // no rung for is dropped.
    const repaired = new Map<number, string>();
    if (!failure) {
      for (const [index, args] of toolArgs) {
        if (args.trim() === "" || isCompleteJson(args)) continue;
        const fixed = repairToolArgs(args);
        if (fixed === null) continue;
        toolArgs.set(index, fixed);
        repaired.set(index, fixed);
      }
      if (repaired.size) rewriteHeldArgs(held, repaired);
    }

    // Retryable means "the client has been shown no text yet": the whole budget
    // went to reasoning, the connection died before any output, or a truncated
    // tool call was held back — and, for that last case, only when nothing else
    // was streamed. Holding the tool deltas does not make the attempt
    // invisible: a preamble written before the call is already on the wire, so
    // retrying replays it (measured: "Let me write that file." twice, then
    // `finish_reason: "stop"`). Text pins the attempt; buffered calls do not.
    const starved = !failure && cutOff && payload === 0;
    // A client that hung up is not a failed turn: retrying would bill a second
    // full prompt to an audience that is gone (measured: 2 upstream requests
    // after one abort).
    const broken = !failure ? brokenToolCall(toolArgs) : undefined;
    const retryable =
      !abort.signal.aborted &&
      payload === 0 &&
      (starved || broken !== undefined || failure !== undefined);
    if (retryable) return { starved, failure, body, retryable, truncatedCall: broken };
    // A tool call the ladder could not repair is unusable: GLM reports
    // truncation with `finish_reason: "tool_calls"` (not "length"), so the
    // budget check cannot catch it — measured at a small max_tokens: 57 chars of
    // arguments, a clean `finish_reason: "tool_calls"`, and JSON ending
    // mid-string. Forwarding it makes the agent parse-fail or write a truncated
    // file, so drop the call and its finish and say what happened.
    if (broken) {
      failure =
        `tool call ${broken.index} was cut off by max_tokens after ${broken.args.length} characters of arguments` +
        "; ask for a smaller edit or raise max_tokens";
    }
    if (!sawFinish && !failure) {
      failure = "upstream ended the stream without a finish_reason; the reply is incomplete";
    }
    // A failed attempt puts nothing more on the wire: a held tool call without a
    // finish frame is not a call the client can act on, and usage for a turn
    // that never completed would be accounting for an answer that does not
    // exist. The turn ends with the error frame instead.
    if (failure) return { starved: false, failure, body, retryable: false };
    // Keep the finish chunk for last, after any error framing.
    for (const h of held.splice(0)) res.write(`data: ${sseJson(h)}\n\n`);
    // Accounting goes out after the finish frame, as its own `choices: []`
    // chunk, and only because the client asked for it with
    // `stream_options.include_usage`. It is never attached to the finish frame:
    // an SDK that reads usage off the finish would then see the count twice.
    if (includeUsage && capturedUsage) {
      res.write(
        `data: ${sseJson({
          id: lastStreamId || `mv-usage-${Date.now()}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: b.model,
          choices: [],
          usage: capturedUsage,
        })}\n\n`,
      );
    }
    // The client asked for accounting and upstream supplied none. Nothing is
    // emitted — inventing zeros is the one thing worse than silence — but the
    // defect is counted, so it is visible instead of a client quietly getting
    // no usage (stream-healing.md §0.4: stream healings are counted, not
    // header-stamped).
    if (includeUsage && !capturedUsage) stats.usageMissing++;
    return { starved: false, body, retryable: false };
  };

  let outcome = await attempt(body, upstream);
  // Measured on the live endpoint (16384 budget, 157k-token prompt): a turn can
  // starve at ANY level, including `low` (1 of 3 runs), and a larger budget does
  // not help — at 65536 the model spent 65534 on reasoning and still wrote
  // nothing. Retrying is therefore the only recovery, and it is silent because
  // nothing has been sent yet.
  // Walk down the model's own ladder: 2 attempts is not enough on a model whose
  // low is already the floor, and a raw "low" can be a level it rejects outright.
  let currentEffort = body.reasoning_effort;
  for (let i = 0; i < MAX_EFFORT_STEPS && outcome.retryable; i++) {
    const lowered = nextLowerEffort(body.model, currentEffort);
    if (lowered === undefined) break;
    currentEffort = lowered;
    stats.reasoningRetries++;
    const retried = await attempt({ ...body, reasoning_effort: lowered });
    // A transport failure is not an effort problem: retrying lower would just
    // fail again, and the first error is the honest one.
    if (retried.failure && !retried.starved) { outcome = retried; break; }
    outcome = retried;
    if (!outcome.retryable) break;
  }

  if (!abort.signal.aborted) {
    // Still empty after every retry: the model wrote no answer at all, so say so
    // rather than forwarding an empty assistant turn.
    if (outcome.starved) {
      outcome.failure =
        "the model exhausted max_tokens on reasoning before writing any answer; " +
        "lower the thinking level";
    }
    // Every rung truncated the tool call: the buffer was never flushed, so the
    // client is holding nothing — report the truncation instead of ending with
    // a bare [DONE], which the client would accept as an empty reply.
    if (outcome.retryable && outcome.truncatedCall) {
      outcome.failure =
        `tool call ${outcome.truncatedCall.index} was cut off by max_tokens after ${outcome.truncatedCall.args.length} characters of arguments` +
        "; ask for a smaller edit or raise max_tokens";
      outcome.retryable = false;
    }
    const failure = outcome.failure;
    if (failure) {
      stats.errors++;
      // An incomplete reply ends the turn as a pure error frame: `choices: []`
      // plus `error`, then `[DONE]`. The old shape rode a synthetic
      // `finish_reason: "incomplete_reasoning"` — not an OpenAI value, and
      // strict SDKs throw on it — on the same frame as the error.
      res.write(`data: ${sseJson(incompleteFrame(lastStreamId, body.model as string, failure))}\n\n`);
    }
  }
  if (!res.writableEnded) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

// One architecture, so the label is a constant: `/health` and `/api/state`
// report it for callers written against the 1.x daemon shape.
const MODE = "in-process" as const;

function createHandler(): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const token = bearer(req);
      const path = (req.url ?? "/").split("?")[0];
      // The listener's own port, taken from the accepted connection rather than
      // a module global: several binds may live in one process (a host plus a
      // test), and a shared variable would have one server report another's.
      const port = req.socket.localPort ?? 0;
      try {
        // A DNS-rebinding page resolves attacker.example to 127.0.0.1 and sends
        // a same-origin GET, so no Origin header appears and the Origin check
        // below never runs; it could then read key fingerprints and spend from
        // /api/state, or POST to spend the quota. Any client that legitimately
        // reaches this loopback port names it as 127.0.0.1, localhost or [::1].
        const host = (req.headers.host ?? "").toLowerCase();
        const hostname = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
        if (hostname && !Object.hasOwn(LOOPBACK_HOSTS, hostname)) {
          return sendError(res, 403, `requests for host "${hostname}" are not allowed; this server is for local agent use`);
        }
        // Any web page can POST to loopback with a CORS-"simple" content type
        // (no preflight), which would spend the user's quota and, for /api/state,
        // read their spend. Native clients (omp, curl, SDKs) send no Origin, so
        // rejecting browser-originated requests costs nothing.
        const origin = req.headers.origin;
        if (origin && !ALLOWED_ORIGINS.has(origin)) {
          return sendError(res, 403, "cross-origin requests are not allowed; this server is for local agent use");
        }
        if (req.method === "OPTIONS") {
          // No wildcard origin: the response carries key fingerprints and
          // spend data, and a browser page has no business reading either.
          res.writeHead(204, {
            "Access-Control-Allow-Headers": "Authorization, Content-Type, anthropic-version, x-api-key",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          });
          return res.end();
        }
        if (path === "/healthz") {
          // Liveness only: it must never touch the network. Awaiting
          // loadCatalog() here made the probe hang for the whole upstream
          // catalog fetch, so a poller gave up while the server was healthy
          // (measured: 8 s catalog). The catalog size is reported only once it
          // is already cached.
          return sendJson(res, 200, {
            ok: true,
            service: SERVICE,
            version: BUILD,
            port,
            pid: process.pid,
            startedAt: stats.startedAt,
            user_agent: userAgent(),
            models: catalog?.models.length ?? null,
          });
        }
        if (path === "/health") {
          // `service` stays the identity contract: a probe that finds our name
          // on a port knows what it reached, and anything else is foreign.
          return sendJson(res, 200, {
            ok: true,
            service: SERVICE,
            version: BUILD,
            mode: MODE,
            port,
            user_agent: userAgent(),
          });
        }
        if (path === "/v1/models") {
          return sendJson(res, 200, { object: "list", data: await loadCatalog(token) });
        }
        // Single-model lookup. Consumers that pin one id call this instead of
        // filtering the list; an unknown id is a 404 with `model_not_found`,
        // never an empty 200. Aliases resolve, but only listed ids answer: a
        // wire id is routable for chat, not a catalog row.
        if (path.startsWith("/v1/models/")) {
          const models = await loadCatalog(token);
          const wanted = decodeURIComponent(path.slice("/v1/models/".length));
          const row = resolveModel(wanted);
          if (row && models.some((m) => m.id === row.id)) return sendJson(res, 200, row);
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(
            JSON.stringify({
              error: {
                message: `model "${wanted}" does not exist or is not available`,
                type: "invalid_request_error",
                code: "model_not_found",
                param: "model",
              },
            }),
          );
        }
        if (path === "/api/state") {
          return sendJson(res, 200, {
            ok: true,
            version: BUILD,
            mode: MODE,
            user_agent: userAgent(),
            uptime_s: Math.round((Date.now() - stats.startedAt) / 1000),
            // Same shape the opencode plugin serves and bin/vibe-quota.sh reads:
            // fingerprints only, the raw keys are bearer secrets and this
            // endpoint is reachable from any local process.
            //
            // Built from every configured key, not from the servable pool: a
            // key cooling after a 401 is exactly what the user needs to see,
            // and hiding it made `/vibe-usage` claim "no key" while
            // MISTRAL_VIBE_KEY was set.
            keys: {
              list: configuredKeys(token).map((k) => ({
                key: fingerprint(k),
                // Seconds still cooling after an auth rejection; 0 means usable.
                cooldown_s: Math.max(0, Math.ceil(((cooldown.get(k) ?? 0) - Date.now()) / 1000)),
              })),
              writable: false,
            },
            requests: {
              total: stats.total,
              errors: stats.errors,
              tokens_in: stats.tokensIn,
              tokens_out: stats.tokensOut,
              tokens_cached: stats.tokensCached,
              // Reasoning is billed against max_tokens; a high value here with
              // short replies means the budget is going to thinking, not output.
              reasoning_out: stats.reasoningOut,
              // Turns whose whole output budget went to reasoning and were
              // retried at `low` without the client ever seeing the empty try.
              reasoning_retries: stats.reasoningRetries,
              // Streams where the client asked for `include_usage` and got no
              // usage chunk. Non-zero means upstream dropped accounting.
              usage_missing: stats.usageMissing,
              cache_hit_pct: stats.tokensIn ? Math.round((1000 * stats.tokensCached) / stats.tokensIn) / 10 : 0,
            },
            budget: await loadBudget(token),
            models: (await loadCatalog(token)).map((m) => m.id),
          });
        }
        if (path === "/v1/chat/completions" && req.method === "POST") {
          return await handleCompletions(req, res, token);
        }
        sendError(res, 404, `unknown route ${req.method} ${path}`);
      } catch (err) {
        stats.errors++;
        if (!res.headersSent) sendError(res, 500, err instanceof Error ? err.message : "internal error");
        else res.end();
      }
    })();
  };
}

export interface RunningServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

/**
 * Record an upstream rejection. `openai` clients surface only status + a short
 * message, so without this the reason a body was refused (the 422 class) is
 * invisible. Never logs the API key or the request messages.
 */
function logUpstreamError(status: number, model: string, effort: unknown, detail: string): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    if ((statSync(ERROR_LOG, { throwIfNoEntry: false })?.size ?? 0) > ERROR_LOG_MAX) {
      renameSync(ERROR_LOG, `${ERROR_LOG}.1`);
    }
    appendFileSync(
      ERROR_LOG,
      `${JSON.stringify({ ts: Date.now(), status, model, effort: typeof effort === "string" ? effort : null, detail: detail.slice(0, 2000) })}\n`,
    );
  } catch {
    // Diagnostics must never break a request.
  }
}

/**
 * Bind `port` on loopback; `0` asks the kernel for a free one.
 *
 * The port is read back from `server.address()` rather than echoed from the
 * argument: a request for 0 that reported 0 would advertise
 * `http://127.0.0.1:0/v1` as the provider's baseUrl and every chat would fail
 * with a connection refused on port zero.
 */
export async function bindServer(port: number): Promise<RunningServer> {
  const server: Server = createServer(createHandler());
  const bound = Promise.withResolvers<void>();
  const onError = (err: NodeJS.ErrnoException) => bound.reject(err);
  server.once("error", onError);
  try {
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      bound.resolve();
    });
    await bound.promise;
  } catch (err) {
    // A failed bind leaves a handle that would keep the event loop alive.
    server.close();
    throw err;
  }
  const actual = (server.address() as AddressInfo | null)?.port ?? 0;
  // Warm the catalog now so the first request does not pay for it.
  void loadCatalog().catch(() => undefined);
  return {
    url: `http://127.0.0.1:${actual}/v1`,
    port: actual,
    close(): Promise<void> {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      return closed.promise;
    },
  };
}

/**
 * The one server this process serves from, bound on the first call.
 *
 * Port 0 means the kernel picks: two hosts, two ports, no coordination. The
 * promise is cached, not the server, so concurrent callers await the same bind
 * instead of racing a second listener into existence.
 */
export function getOrBindServer(): Promise<RunningServer> {
  runningServer ??= bindServer(0);
  return runningServer;
}

// ---------- quota rendering ----------

type Budget = { used_pct: number; total: number; currency: string; reset: string };

/** Coerce a JSON number or numeric string; anything else is unknown. */
function numeric(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** Money for display; a negative remainder keeps its sign inside the dollar. */
/** Exposed for tests: the recovery walk is per-model, not a fixed level. */
export function effortLadder(model: unknown): string[] {
  const wireId = wireModel(model);
  const table = Object.hasOwn(REASONING_EFFORTS, wireId) ? REASONING_EFFORTS[wireId] : undefined;
  if (!table) return [];
  const wire = new Set(Object.values(table));
  return [...wire].sort((a, b) => (EFFORT_RANK[b] ?? 0) - (EFFORT_RANK[a] ?? 0));
}

export function money(amount: number): string {
  return `${amount < 0 ? "-$" : "$"}${Math.abs(amount).toFixed(2)}`;
}

// Exported for tests: the budget cache (60 s) makes HTTP-level assertions
// order-dependent, so the parsing/formatting contract is tested directly.
export function readBudgetValue(value: unknown): Budget | undefined {
  const b = rec(value);
  if (!b) return undefined;
  const nested = rec(b.vibe_budget);
  const src = nested ?? b;
  const total = numeric(src.initial_budget) ?? 0;
  if (!total) return undefined;
  // `usage_percentage` is already a percent (0.56 == 0.56% of $300 == $1.69),
  // not a fraction: multiplying by 100 overstates spend by 100x. A missing or
  // non-numeric value is unknown, NOT zero — reporting 0% would claim the whole
  // budget is unspent.
  const pct = numeric(src.usage_percentage);
  if (pct === undefined) return undefined;
  return {
    used_pct: pct,
    total,
    currency: typeof src.currency === "string" && src.currency ? src.currency : "USD",
    reset: (typeof src.reset_at === "string" && src.reset_at ? src.reset_at : "unknown").split("T")[0],
  };
}

async function quotaText(): Promise<string> {
  const data = rec(await loadBudget());
  const budget = readBudgetValue(data);
  const configured = configuredKeys().length;
  // Counted from configured keys, never from the servable pool: a key cooling
  // after a 401 is still configured, and reporting "no key: run /login" while
  // MISTRAL_VIBE_KEY is set sends the user to re-enter a key they already have.
  const keyLine = configured
    ? `keys ${configured} configured`
    : "no key: run /login, set MISTRAL_VIBE_KEY, or write ~/.mistral-vibe/keys.json";
  if (!budget) {
    // Two independent facts: whether the budget could be read, and whether a key
    // exists at all. Printing only the first hid a configured-but-cooling key.
    return ["Mistral Vibe quota", "budget unavailable: Mistral did not return a usable response", keyLine].join("\n");
  }
  const spent = budget.total * (budget.used_pct / 100);
  const lines = [
    "Mistral Vibe quota",
    `used ${budget.used_pct.toFixed(2)}% of $${Math.floor(budget.total)} ${budget.currency} (approx ${money(spent)})`,
    `left ${(100 - budget.used_pct).toFixed(2)}% (approx ${money(budget.total - spent)})`,
    `resets ${budget.reset}`,
    keyLine,
    `form ${providerForm}`,
    ...(stats.tokensIn
      ? [
          `cache ${stats.tokensCached} of ${stats.tokensIn} prompt tokens replayed from Mistral's prefix cache (${
            Math.round((1000 * stats.tokensCached) / stats.tokensIn) / 10
          }%)`,
        ]
      : []),
  ];
  const usage = rec(data?.usage);
  if (usage) {
    const today = rec(usage.today);
    if (today) {
      lines.push(
        `today ${today.requests ?? "?"} requests, ${today.prompt_tokens ?? "?"} in / ${today.completion_tokens ?? "?"} out`,
      );
    }
  }
  return lines.join("\n");
}

// ---------- provider models ----------

/**
 * The models the host's picker offers.
 *
 * Derived from the live, tier-filtered catalog rather than a hardcoded list: a
 * fixed list is wrong for every key it was not measured on — it offered five
 * models on a key granted thirty-seven, and offered paid models to a free key
 * that answers 403 tier_not_allowed on them. `loadCatalog` has already applied
 * the grant filter and the chat-only filter by the time this runs.
 *
 * Falls back to FALLBACK_MODELS when the catalog cannot be loaded, so a host
 * that starts offline still has a working provider.
 */
const PI_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"] as const;

/** pi thinking levels mapped onto the levels this model accepts. */
function thinkingMapFor(id: string): Record<string, string | null> | undefined {
  const wire = wireModel(id);
  const table = Object.hasOwn(REASONING_EFFORTS, wire) ? REASONING_EFFORTS[wire] : undefined;
  if (!table) return undefined;
  const map: Record<string, string | null> = {};
  for (const level of PI_THINKING_LEVELS) map[level] = mapReasoning(level, wire) ?? null;
  return map;
}

async function providerModels(token?: string): Promise<ProviderModel[]> {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let rows: CatalogModel[];
  try {
    rows = await loadCatalog(token);
  } catch {
    rows = FALLBACK_MODELS.map((m) => catalogEntry(m.id, { context: m.context }));
  }
  return rows.map((row) => {
    const model: ProviderModel = {
      id: row.id,
      name: row.name,
      maxTokens: row.max_completion_tokens,
      reasoning: row.capabilities.reasoning,
      input: row.capabilities.vision ? ["text", "image"] : ["text"],
      cost: zero,
      contextWindow: row.context_length,
    };
    // A model that rejects every sampled level must not advertise any: an
    // unlisted definition would let the picker offer a level upstream 400s on.
    const thinking = row.capabilities.reasoning ? thinkingMapFor(row.id) : undefined;
    if (thinking && Object.values(thinking).some((v) => v !== null)) model.thinkingLevelMap = thinking;
    return model;
  });
}

// ---------- extension ----------

// Registration path, surfaced in /vibe-usage: "oauth" means the /login block
// registered (the only path this build supports).
let providerForm: "oauth" | "unknown" = "unknown";

/** The cached bind. Promise, not server: two concurrent loads share one bind. */
let runningServer: Promise<RunningServer> | null = null;

export default async function mistralVibe(pi: Pi): Promise<void> {
  const server = await getOrBindServer();
  providerForm = "oauth";

  // /login entry via the config form's `oauth` block — the same mechanism the
  // bundled pi packages and freepi use. pi requires `apiKey` when registering
  // models *unless* `oauth` is present, and with oauth present its composer
  // skips fabricating a bare API-key login, so this block is the only /login
  // entry and it can prompt for the Vibe key itself.
  pi.registerProvider("mistral-vibe", {
    name: "Mistral Vibe",
    baseUrl: server.url,
    api: "openai-completions",
    compat: { supportsStore: false, supportsReasoningEffort: true, maxTokensField: "max_tokens" },
    models: await providerModels(),
    oauth: {
      name: "Mistral Vibe API key",
      loginLabel: "Paste a Mistral Vibe key",
      async login(callbacks: OAuthCallbacks): Promise<OAuthCredentials> {
        // Secret prompt so the key never echoes; the credential carries it in
        // `access`, exactly like an OAuth token.
        const key = (await callbacks.onPrompt({ message: "Mistral Vibe key (mstrl_…)", type: "secret" })).trim();
        if (!key) throw new Error("no key entered");
        // Validate before storing: a wrong key would otherwise surface later as
        // a confusing 401 on the first chat.
        const res = await fetch(`${UPSTREAM}/v1/billing/budget`, {
          headers: { Authorization: `Bearer ${key}`, "User-Agent": userAgent() },
          signal: AbortSignal.timeout(20_000),
        }).catch(() => undefined);
        if (res && !res.ok && res.status !== 429) throw new Error(`key rejected (HTTP ${res.status})`);
        return { refresh: key, access: key, expires: Date.now() + 10 * 365 * 24 * 3_600_000 };
      },
      // The "token" never expires; re-validate cheaply and never force a re-login.
      async refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
        return { ...credentials, expires: Date.now() + 10 * 365 * 24 * 3_600_000 };
      },
      getApiKey(credentials: OAuthCredentials): string {
        return credentials.access;
      },
    },
  });
  registerCommand(pi);
}

function registerCommand(pi: Pi): void {
  pi.registerCommand("vibe-usage", {
    description: "Show Mistral Vibe usage (used %, $ left, reset date, keys)",
    handler: async (_args: string, ctx: CommandCtx) => {
      const text = await quotaText();
      // In print mode (omp -p) a ui object exists but its notify goes nowhere;
      // only a real TUI shows it.
      if (ctx?.hasUI && ctx.ui?.notify) ctx.ui.notify(text, "info");
      else console.log(text);
    },
  });
}
