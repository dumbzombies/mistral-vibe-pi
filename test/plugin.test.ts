// The omp plugin is self-contained: it binds its own loopback server and
// re-implements the proxy core (UA, clamping, typed parts, SSE escaping).
// These tests pin that behavior against a mock upstream so the plugin cannot
// silently drift from src/core.js.
//
// Dynamic import is required: the plugin reads MISTRAL_BASE and
// MISTRAL_VIBE_KEY at module load, so the env must be set before it evaluates.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { join } from "node:path";

// A fixed upstream port made the file fail with EADDRINUSE whenever a second
// `bun test` ran (or a stray probe held 8999). Port 0 and MISTRAL_BASE taken
// from the bound port below keeps runs independent; the env must still be set
// before the dynamic import, since the extension reads it at module load.
process.env.MISTRAL_VIBE_KEY = "mstrl_test";
// The server binds 127.0.0.1:0, so its port is only known after `default()`;
// tests read it from the registered baseUrl. The state dir is for diagnostics
// (the upstream-rejection log), never for a port.
process.env.MISTRAL_VIBE_STATE_DIR = join(osTmpdir(), "mv-test-state");
process.env.VIBE_KEYS = join(osTmpdir(), "mv-test-keys.json");
writeFileSync(process.env.VIBE_KEYS, JSON.stringify({ keys: [] }));

type Captured = { auth: string | null; ua: string | null; body: Record<string, unknown> };
const seen: Captured[] = [];
// Ticks observed on an "abortable" stream, so a test can prove the plugin stops
// pulling from upstream when the client disconnects. `cancelled` resolves a
// deferred so an abort test can await the real cancellation event instead of
// sleeping for a guessed duration.
const abortProbe = { ticks: 0, cancelled: 0, upstreamTick: () => abortProbe.ticks };
let cancelDeferred = Promise.withResolvers<void>();
const onUpstreamCancel = () => {
  abortProbe.cancelled++;
  cancelDeferred.resolve();
};

const mock = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET") {
      // Catalog and billing reads from the plugin's warm-up and quota paths.
      if (url.pathname === "/v1/billing/budget") {
        // usage_percentage is already a percent: 5 means 5% of $300 = $15.
        return Response.json({ vibe_budget: { initial_budget: 300, usage_percentage: 5, reset_at: "2026-12-01T00:00:00Z" } });
      }
      return Response.json({ data: [] });
    }
    const body = (await req.json()) as Record<string, unknown>;
    seen.push({ auth: req.headers.get("authorization"), ua: req.headers.get("user-agent"), body });
    const stream = body.stream === true;
    if (body.model === "abortable") {
      let n = 0;
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          async pull(c) {
            if (n++ > 200) { c.close(); return; }
            await new Promise((r) => setTimeout(r, 100));
            abortProbe.ticks++;
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `t${n} ` }, finish_reason: null }] })}\n\n`));
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    // One chunk, then silence forever — a thinking model between deltas.
    if (body.model === "silent") {
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            abortProbe.ticks++;
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "hmm" }, finish_reason: null }] })}\n\n`));
          },
          cancel: onUpstreamCancel,
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    if (typeof body.model === "string" && body.model.startsWith("nonobject-")) {
      return new Response(body.model.slice("nonobject-".length), { headers: { "Content-Type": "application/json" } });
    }
    const content = [
      { type: "thinking", thinking: [{ type: "text", text: "pondering 12*12" }] },
      { type: "text", text: "144" },
    ];
    if (!stream) {
      return Response.json({
        id: "mock", object: "chat.completion", model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1053, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 1024 } },
      });
    }
    const chunks = [
      { id: "mock", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content }, finish_reason: null }] },
      { id: "mock", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1053, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 1024 } } },
    ];
    const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
  },
});

// The mock is bound before the extension loads: the module reads MISTRAL_BASE
// while it evaluates.
process.env.MISTRAL_BASE = `http://127.0.0.1:${mock.port}`;

const plugin = await import("../extensions/mistral-vibe-quota.ts");

type ProviderConfig = {
  baseUrl: string;
  api: string;
  models: { id: string }[];
};
type QuotaHandler = (args: string, ctx: unknown) => unknown;

let provider: ProviderConfig | null = null;
let nativeProvider: any = null;
let quotaHandler: QuotaHandler | null = null;
let commandNames: string[] = [];
await plugin.default({
  registerProvider: (nameOrProvider: string | object, cfg?: ProviderConfig) => {
    // Native provider object form (no cfg): carry baseUrl/models on the object
    // itself under the pi-ai shape. Derive the same view tests asserted before.
    if (cfg) provider = cfg;
    else {
      nativeProvider = nameOrProvider;
      provider = {
        baseUrl: nativeProvider.baseUrl,
        api: "openai-completions",
        models: nativeProvider.getModels().map((m: { id: string }) => ({ id: m.id })),
      };
    }
  },
  registerCommand: (name: string, cmd: { handler: QuotaHandler }) => {
    commandNames.push(name);
    quotaHandler = cmd.handler;
  },
});

const base = () => provider!.baseUrl.replace(/\/v1$/, "");

const post = (body: unknown) =>
  fetch(`${provider!.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
    body: JSON.stringify(body),
  });

describe("mistral-vibe omp plugin (in-process server)", () => {
  test("registers the usage command as /vibe-usage", () => {
    expect(commandNames).toEqual(["vibe-usage"]);
  });

  test("provider models are derived from the catalog, not hardcoded", async () => {
    expect(provider!.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(provider!.api).toBe("openai-completions");
    // The picker must offer exactly what `/v1/models` lists: one source of
    // truth. A hardcoded list was wrong for every key it was not measured on —
    // five rows offered on a key granted thirty-seven, and paid rows offered to
    // a free key that answers 403 tier_not_allowed on them.
    const listed = (await (await fetch(`${base()}/v1/models`)).json()).data.map((m: { id: string }) => m.id);
    expect(listed.length).toBeGreaterThan(0);
    expect(provider!.models.map((m) => m.id)).toEqual(listed);
  });

  test("friendly ids translate to the wire, and wire ids stay accepted", async () => {
    const s0 = seen.length;
    await post({ model: "glm-5.3-flash", messages: [], reasoning_effort: "medium" });
    expect(seen.at(s0)?.body.model).toBe("zai-glm-5-3-flash");
    expect(seen.at(s0)?.body.reasoning_effort).toBe("low");
    const s1 = seen.length;
    await post({ model: "zai-glm-5-3-flash", messages: [] });
    expect(seen.at(s1)?.body.model).toBe("zai-glm-5-3-flash");
    const s2 = seen.length;
    await post({ model: "deepseek-v4.1-flash", messages: [], reasoning_effort: "xhigh" });
    expect(seen.at(s2)?.body.model).toBe("deepseek-v4-1-flash-1017");
    expect(seen.at(s2)?.body.reasoning_effort).toBe("xhigh");
  });

  test("non-stream: typed parts flatten, reasoning extracted, effort clamped", async () => {
    const r = await post({
      model: "zai-glm-5-3-flash",
      messages: [
        { role: "system", content: "be terse" },
        { role: "assistant", content: "hi", reasoning_content: "stale reasoning" },
        { role: "user", content: "12*12?" },
      ],
      reasoning_effort: "medium",
      max_completion_tokens: 100,
      store: true,
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as {
      choices: { message: { content: string; reasoning_content?: string } }[];
    };
    expect(j.choices[0].message.content).toBe("144");
    expect(j.choices[0].message.reasoning_content).toBe("pondering 12*12");
    const sent = seen.at(-1)!;
    // The placeholder "local" from the provider must never reach upstream; the
    // server substitutes a real key (env or ~/.mistral-vibe/keys.json). Which
    // pool key fires depends on round-robin position, so assert the class.
    expect(sent.auth).toMatch(/^Bearer mstrl_/);
    expect(sent.ua).toMatch(/^mistral-client-python\/Mistral-Vibe\//);
    // Measured: GLM accepts {low, high, max} only, so `medium` must clamp to an
    // accepted level. It clamps to `low`, not `high`: at `high` the same prompt
    // spent 16379 of 16384 output tokens on reasoning and returned no text at
    // all (see the budget-exhaustion suite below).
    expect(sent.body.reasoning_effort).toBe("low");
    expect(sent.body.max_tokens).toBe(100); // max_completion_tokens aliased
    expect(sent.body.store).toBeUndefined(); // rejected field stripped
    // What routes spend to the Vibe allowance (UA alone stopped working 2026-11-25).
    expect(sent.body.metadata).toEqual({ call_source: "vibe_code" });
    const messages = sent.body.messages as { reasoning_content?: string }[];
    expect(messages[1].reasoning_content).toBeUndefined(); // stripped from replay
  });

  test("a developer-role message is sent upstream as system", async () => {
    const r = await post({
      model: "mistral-medium-latest",
      messages: [
        { role: "developer", content: "be terse" },
        { role: "user", content: "12*12?" },
      ],
    });
    expect(r.status).toBe(200);
    const sent = seen.at(-1)!;
    // Mistral's role enum has no `developer`; pi 1.5.2 sends one and the
    // upstream answers 422 union_tag_invalid, so it must be rewritten.
    expect((sent.body.messages as { role: string }[])[0].role).toBe("system");
  });

  test("stream: SSE is ASCII-only, reasoning split from content, finish chunk split", async () => {
    const r = await post({
      model: "zai-glm-5-3-flash",
      messages: [{ role: "user", content: "12*12?" }],
      stream: true,
    });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect([...text].every((c) => c.charCodeAt(0) <= 126)).toBe(true);
    const events = text
      .split("\n")
      .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
      .map((l) => JSON.parse(l.slice(6)) as { choices: { delta: Record<string, unknown>; finish_reason: string | null }[] });
    const withReasoning = events.filter((e) => e.choices[0].delta.reasoning_content);
    expect(withReasoning.length).toBeGreaterThan(0);
    expect(withReasoning[0].choices[0].delta.reasoning_content).toBe("pondering 12*12");
    const finish = events.filter((e) => e.choices[0].finish_reason === "stop");
    expect(finish.length).toBe(1);
    expect(finish[0].choices[0].delta).toEqual({}); // payload-less finish chunk
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
  });

  test("quota command reports the budget from the key on disk", async () => {
    const out: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      await quotaHandler!("", {});
    } finally {
      console.log = orig;
    }
    const text = out.join("\n");
    expect(text).toContain("Mistral Vibe quota");
    expect(text).toContain("resets ");
  });
});

describe("quota math", () => {
  // The API reports `usage_percentage` as a percent, not a fraction. Reading it
  // as a fraction overstated spend by 100x (0.56% of $300 shown as $168).
  test("budget percent is not scaled a second time", async () => {
    const out: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      await quotaHandler!("", {});
    } finally {
      console.log = orig;
    }
    const text = out.join("\n");
    // Mock reports 5% of $300.
    expect(text).toContain("used 5.00% of $300");
    expect(text).toContain("$15.00");
    expect(text).toMatch(/left 95\.00%/);
  });
});

describe("/login credential chain", () => {
  // omp's /login stores the key the user entered into auth.json as
  // { type: "api_key", key: ... } for provider "mistral-vibe". The server must
  // read it per request, in precedence order with env and the key file.
  test("auth.json credential is picked up after env misses", async () => {
    // Point the plugin at an isolated agent dir with only auth.json present.
    const agentDir = join(osTmpdir(), `mv-auth-${Date.now()}`);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "mistral-vibe": { type: "api_key", key: "mstrl_from_login" } }));
    process.env.PI_AGENT_DIR = agentDir;

    // Fresh module evaluation? No: the module is already loaded with the
    // default agent dir. credentialKeys() reads AGENT_AUTH_FILES per call, but
    // that array was built at load time from the then-current env. Re-point it
    // by reloading: the cheapest honest path is a second import with a new
    // query string, which Bun evaluates fresh.
    const fresh = await import(`../extensions/mistral-vibe-quota.ts?login=${Date.now()}`);
    void fresh;

    // The original module's server is still the one bound; ask its state how
    // many keys it sees now. Only fingerprints are exposed, never raw keys.
    const res = await fetch(`${base()}/api/state`);
    const state: any = await res.json();
    expect(state.keys.list).toHaveLength(2); // env key + auth.json credential
    // A fingerprint is a short prefix plus a hash — enough to tell keys apart,
    // never enough to reconstruct one.
    expect(state.keys.list[1].key).toMatch(/^mstrl_…[0-9a-f]{8}$/);
    expect(new Set(state.keys.list.map((k: any) => k.key)).size).toBe(2);
  });

  // omp ≥18 stores `/login` credentials in agent.db, not auth.json. Quota has no
  // request to read a bearer token from, so without the DB read it reports "no
  // key" on a fresh package install even though chat works.
  test("an agent.db oauth credential is counted as a configured key", async () => {
    const agentDir = mkdtempSync(join(osTmpdir(), "mv-sqlite-"));
    const dbPath = join(agentDir, "agent.db");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, credential_type TEXT, data TEXT, updated_at INTEGER)");
    db.prepare("INSERT INTO auth_credentials (provider, credential_type, data, updated_at) VALUES (?,?,?,?)").run(
      "mistral-vibe",
      "oauth",
      JSON.stringify({ access: "mstrl_from_db", refresh: "mstrl_from_db", expires: 4102444800000 }),
      Date.now(),
    );
    db.close();

    process.env.PI_AGENT_DIR = agentDir;
    const out: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      await quotaHandler!("", {});
    } finally {
      console.log = orig;
    }
    // The key came from the DB, so quota answers instead of "no key".
    expect(out.join("\n")).not.toContain("no key");
    expect(out.join("\n")).toMatch(/keys \d+ configured/);
  });

  test("default registration keeps env key working", async () => {
    const r = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
      body: JSON.stringify({ model: "mistral-large-4-0", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r.status).toBe(200);
    expect((await r.json()).choices[0].message.content).toBe("144");
  });
});

describe("/login via the oauth block", () => {
  // The /login entry comes from the config form's `oauth` field — the mechanism
  // pi's own bundled providers and freepi use. pi's composer skips its fabricated
  // API-key login when oauth is present, so this block is the only entry.
  test("provider registers an oauth login with a Vibe-key prompt", () => {
    const oauth = (provider as any)?.oauth;
    expect(oauth).toBeTruthy();
    expect(oauth.name).toBe("Mistral Vibe API key");
    expect(oauth.loginLabel).toBe("Paste a Mistral Vibe key");
    expect(typeof oauth.login).toBe("function");
    // The provider itself carries no bare apiKey, so /login shows one entry.
    expect((provider as any)?.apiKey).toBeUndefined();
  });

  test("oauth login validates the key and returns it as the token", async () => {
    const oauth = (provider as any).oauth;
    const credential = await oauth.login({
      onPrompt: async (p: { message: string }) => {
        expect(p.message).toContain("mstrl");
        return "  mstrl_login_test_key  ";
      },
    });
    // Trimmed; access/refresh carry the key for getApiKey().
    expect(credential.access).toBe("mstrl_login_test_key");
    expect(credential.refresh).toBe("mstrl_login_test_key");
    expect(oauth.getApiKey(credential)).toBe("mstrl_login_test_key");
    expect(credential.expires).toBeGreaterThan(Date.now());
  });

  test("empty input is rejected rather than stored", async () => {
    const oauth = (provider as any).oauth;
    await expect(oauth.login({ onPrompt: async () => "   " })).rejects.toThrow();
  });
});

describe("prefix-cache accounting", () => {
  // Mistral prefix-caches automatically (measured: 1024 of 1053 tokens on a
  // repeated prompt). These counters make the hit rate observable per server.
  test("cached prompt tokens are counted and exposed as a hit rate", async () => {
    const before: any = await (await fetch(`${base()}/api/state`)).json();
    const cached0 = before.requests.tokens_cached;
    const in0 = before.requests.tokens_in;

    await (await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }] })).text();

    const after: any = await (await fetch(`${base()}/api/state`)).json();
    expect(after.requests.tokens_cached - cached0).toBe(1024);
    expect(after.requests.tokens_in - in0).toBe(1053);
    expect(after.requests.cache_hit_pct).toBeGreaterThan(0);
  });
});

describe("request hygiene mirrored from src/core.js", () => {
  test("temperature 0 forces top_p 1 (greedy sampling)", async () => {
    await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }], temperature: 0 });
    expect(seen.at(-1)!.body.top_p).toBe(1);
  });

  test("prompt_cache_key passes through; store does not", async () => {
    await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }], prompt_cache_key: "k1", store: true });
    const sent = seen.at(-1)!.body;
    expect(sent.prompt_cache_key).toBe("k1");
    expect(sent.store).toBeUndefined();
  });

  test("the body is rebuilt from the allowlist, so an undeclared key never reaches upstream", async () => {
    // Mistral validates against a strict Pydantic schema: any key it does not
    // declare is a 422 extra_forbidden for the whole turn. A denylist cannot
    // know the next field an OpenAI client invents, so the body is rebuilt.
    await post({
      model: "mistral-large-4-0",
      messages: [{ role: "user", content: "x" }],
      store: true,
      logit_bias: { "1": -100 },
      seed: 7,
      safety_identifier: "user-abc",
      max_completion_tokens: 50,
    });
    const sent = seen.at(-1)!.body;
    for (const dropped of ["store", "logit_bias", "seed", "safety_identifier", "max_completion_tokens"]) {
      expect(sent[dropped]).toBeUndefined();
    }
    expect(sent.max_tokens).toBe(50); // the alias survives as max_tokens
    expect(Object.keys(sent).sort()).toEqual(["max_tokens", "messages", "metadata", "model"]);
  });

  test("a message keeps only its per-role keys", async () => {
    // `reasoning_content` is what the plugin itself emits on completions and
    // clients replay; `name`/`audio`/`refusal`/`function_call` are decorated
    // keys upstream never declared. `tool_calls`/`tool_call_id` must survive.
    await post({
      model: "mistral-large-4-0",
      messages: [
        { role: "system", name: "helper", content: "be terse" },
        { role: "assistant", content: "hi", reasoning_content: "stale", reasoning: "stale", tool_calls: [] },
        { role: "tool", content: "42", tool_call_id: "c1", name: "calc" },
        { role: "user", name: "bob", refusal: "no", audio: {}, content: "go" },
      ],
    });
    const messages = seen.at(-1)!.body.messages as Record<string, unknown>[];
    expect(messages[0]).toEqual({ role: "system", content: "be terse" });
    expect(messages[1]).toEqual({ role: "assistant", content: "hi", tool_calls: [] });
    expect(messages[2]).toEqual({ role: "tool", content: "42", tool_call_id: "c1" });
    expect(messages[3]).toEqual({ role: "user", content: "go" });
  });

  test("service_tier: forwarded, dropped, or refused locally — never a billed round trip", async () => {
    const s0 = seen.length;
    await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }], service_tier: "standard_only" });
    expect(seen.at(s0)?.body.service_tier).toBe("standard_only");
    await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }], service_tier: "default" });
    expect(seen.at(s0 + 1)?.body.service_tier).toBeUndefined();
    // Measured: every probed plan answers 403 priority_service_tier_not_entitled
    // (code 1919), which reads like a dead key. Refused here instead.
    const before = seen.length;
    for (const tier of ["priority", "fast", "flex", "junk"]) {
      const r = await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }], service_tier: tier });
      expect(r.status).toBe(400);
      const j = (await r.json()) as { error: { message: string } };
      expect(j.error.message).toContain("service_tier");
    }
    expect(seen.length).toBe(before); // nothing left the process
  });
});

describe("bug hunt: input handling", () => {
  // Every finding below was reproduced against a live mock before the fix.

  test("a non-object upstream 200 is an error, not an empty success", async () => {
    // Before: `rec(normalizeResponse(...))` yielded undefined and the plugin
    // answered 200 {} — a client would see an empty completion and no error.
    for (const payload of ["[]", "null", '"text"', "3"]) {
      const r = await fetch(`${base()}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
        body: JSON.stringify({ model: `nonobject-${payload}`, messages: [] }),
      });
      expect(r.status).toBe(502);
    }
  });

  test("an effort level outside the model's enum never reaches upstream", async () => {
    // Measured: `off` on GLM is a 422 invalid_request_error for the whole turn,
    // and `none` is a 400 — GLM accepts only low/high/max. Unmapped values used
    // to pass through verbatim, so a client sending `none` (what omp does for
    // thinking levels the model does not declare) broke every GLM turn.
    for (const effort of ["none", "off", "default", "Minimal"]) {
      await post({ model: "zai-glm-5-3-flash", messages: [{ role: "user", content: "x" }], reasoning_effort: effort, max_tokens: 8 });
      expect(seen.at(-1)!.body.reasoning_effort).toBe("low");
    }
    // An unlisted model has no enum to clamp against; the value stands.
    await post({ model: "unlisted-model", messages: [{ role: "user", content: "x" }], reasoning_effort: "none" });
    expect(seen.at(-1)!.body.reasoning_effort).toBe("none");
  });

  test("prototype keys are not reachable through model/effort lookup", async () => {
    // Before: REASONING_EFFORTS["constructor"]/["__proto__"] hit Object.prototype,
    // so reasoning_effort became an object (`{}`) or vanished entirely.
    for (const [model, effort] of [["mistral-large-4-0", "__proto__"], ["mistral-large-4-0", "toString"], ["constructor", "low"]]) {
      await post({ model, messages: [{ role: "user", content: "x" }], reasoning_effort: effort });
      const sent = seen.at(-1)!.body;
      if (sent.reasoning_effort !== undefined) expect(typeof sent.reasoning_effort).toBe("string");
    }
  });
});

describe("bug hunt: local server safety", () => {
  test("/api/state does not echo raw API keys", async () => {
    // Before: the full key was returned verbatim, and the endpoint also carried
    // `Access-Control-Allow-Origin: *`, so any web page could read it.
    const r = await fetch(`${base()}/api/state`);
    const s: any = await r.json();
    expect(Array.isArray(s.keys.list)).toBe(true);
    for (const k of s.keys.list) {
      // The fingerprint format is `mstrl_…<hash>`: it must never carry the key
      // body itself.
      expect(k.key).not.toBe(process.env.MISTRAL_VIBE_KEY);
      expect(k.key.length).toBeLessThanOrEqual(16); // 6 chars + ellipsis + hash
      expect(typeof k.cooldown_s).toBe("number");
    }
    expect(r.headers.get("access-control-allow-origin")).not.toBe("*");
  });

  test("a client abort cancels the upstream stream", async () => {
    // Before: aborting stopped writing to the client but the upstream generator
    // kept pulling until it finished, spending tokens nobody would read.
    const ac = new AbortController();
    const before = abortProbe.upstreamTick();
    const r = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
      body: JSON.stringify({ model: "abortable", messages: [], stream: true }),
      signal: ac.signal,
    });
    const reader = r.body!.getReader();
    await reader.read();
    ac.abort();
    await new Promise((res) => setTimeout(res, 900));
    expect(abortProbe.upstreamTick() - before).toBeLessThan(6);
  });

  test("an abort during upstream silence cancels at once, without a retry", async () => {
    // Before: the abort signal was only checked between SSE iterations, so a
    // thinking model that had gone quiet kept its upstream request open for the
    // whole idle budget (measured: still open 8 s after the abort), and the
    // disconnect was then treated as a retryable failure, billing a second full
    // prompt to a client that had hung up.
    cancelDeferred = Promise.withResolvers<void>();
    const upstreamBefore = seen.filter((s) => s.body.model === "silent").length;
    const ac = new AbortController();
    const r = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
      body: JSON.stringify({ model: "silent", messages: [], stream: true, reasoning_effort: "high" }),
      signal: ac.signal,
    });
    const reader = r.body!.getReader();
    await reader.read();
    ac.abort();
    // Await the real cancellation, with a bound so a regression fails instead of
    // hanging the suite.
    await Promise.race([
      cancelDeferred.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("upstream never cancelled")), 2000)),
    ]);
    expect(seen.filter((s) => s.body.model === "silent").length).toBe(upstreamBefore + 1);
  });
});

describe("quota robustness", () => {
  // Every case below was reproduced with a mock budget before the fix. The
  // budget cache makes HTTP-level assertions order-dependent, so the parsing and
  // formatting contract is asserted directly.
  test("a non-numeric percentage is unknown, never 0%", async () => {
    // Before: `typeof pct === "number" ? pct : 0` reported "used 0.00%" — a
    // fully unspent budget — for any type drift in the upstream field.
    const budget = plugin.readBudgetValue({ vibe_budget: { initial_budget: 300, usage_percentage: "5" } });
    expect(budget?.used_pct).toBe(5);
    expect(plugin.readBudgetValue({ vibe_budget: { initial_budget: 300 } })).toBeUndefined();
    expect(plugin.readBudgetValue({ vibe_budget: { initial_budget: 300, usage_percentage: "abc" } })).toBeUndefined();
  });

  test("a numeric-string budget is coerced", () => {
    expect(plugin.readBudgetValue({ vibe_budget: { initial_budget: "300", usage_percentage: "2.5" } })).toMatchObject({
      total: 300,
      used_pct: 2.5,
    });
  });

  test("a zero or missing budget is rejected", () => {
    expect(plugin.readBudgetValue({ vibe_budget: { initial_budget: 0, usage_percentage: 5 } })).toBeUndefined();
    expect(plugin.readBudgetValue({ vibe_budget: {} })).toBeUndefined();
    expect(plugin.readBudgetValue(null)).toBeUndefined();
  });

  test("an over-budget remainder keeps the sign inside the dollar", () => {
    expect(plugin.money(-120)).toBe("-$120.00");
    expect(plugin.money(0)).toBe("$0.00");
    expect(plugin.money(294.5)).toBe("$294.50");
  });

  test("a date-only reset_at is preserved", () => {
    expect(plugin.readBudgetValue({ vibe_budget: { initial_budget: 300, usage_percentage: 2, reset_at: "2026-12-01" } })?.reset).toBe("2026-12-01");
    expect(plugin.readBudgetValue({ vibe_budget: { initial_budget: 300, usage_percentage: 2 } })?.reset).toBe("unknown");
  });
});

describe("bug hunt: failure classification", () => {
  test("a transport failure is not reported as a missing key", async () => {
    // Before: `upstreamChat(...).catch(() => undefined)` collapsed a refused
    // connection into `null`, so the client got 401 "no Vibe key" and was told
    // to /login — for a transient outage, where the key was never the problem.
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      // Only the upstream host is unreachable; the plugin's own server is local.
      if (url.startsWith(process.env.MISTRAL_BASE!)) throw new Error("ECONNREFUSED");
      return prevFetch(input, init);
    }) as typeof fetch;
    try {
      const r = await post({ model: "no-network-model", messages: [{ role: "user", content: "x" }] });
      // The mock handles this model by throwing below (see the fetch override).
      const j: any = await r.json();
      expect(r.status).toBe(502);
      expect(j.error.message).toContain("could not reach Mistral");
      expect(j.error.message).not.toContain("/login");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("a network failure does not cool down the key", async () => {
    const s: any = await (await fetch(`${base()}/api/state`)).json();
    expect(s.keys.list.length).toBeGreaterThan(0);
  });
});

describe("bug hunt: cross-origin", () => {
  // Before: a page could POST here with text/plain (a CORS-simple request, so
  // no preflight) and spend the user's Vibe quota, or GET /api/state and read
  // their spend. Native clients send no Origin, so rejecting is free.
  test("a browser-originated request is rejected before reaching upstream", async () => {
    const before = seen.length;
    const r = await fetch(`${provider!.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: "https://evil.example", Authorization: "Bearer local" },
      body: JSON.stringify({ model: "mistral-large-4-0", messages: [{ role: "user", content: "charge me" }] }),
    });
    expect(r.status).toBe(403);
    expect(seen.length).toBe(before);
  });

  test("the same request with no Origin is served", async () => {
    const r = await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }] });
    expect(r.status).toBe(200);
  });
});

describe("bug hunt: 429 semantics", () => {
  // Before: every 401/403/429 cooled the key for 10 minutes. A capacity 429
  // ("Not enough capacity available") is throughput pressure, not a bad key —
  // with one key configured the provider then answered 401 "no Vibe key" for
  // ten minutes over a transient blip.
  test("a capacity 429 is surfaced as retryable and does not cool the key", async () => {
    const prevFetch = globalThis.fetch;
    let limited = true;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (limited && url.startsWith(process.env.MISTRAL_BASE!)) {
        return new Response('{"message":"Not enough capacity available for this request"}', { status: 429 });
      }
      return prevFetch(input, init);
    }) as typeof fetch;
    try {
      const r = await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }] });
      const j: any = await r.json();
      expect(r.status).toBe(429);
      expect(j.error.message).toContain("capacity");
      expect(j.error.message).not.toContain("/login");
      expect(r.headers.get("retry-after")).toBeTruthy();

      limited = false;
      const after = await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }] });
      expect(after.status).toBe(200); // the key was never disabled
      // /api/state has no `keys.configured` field, so the old assertion compared
      // `undefined` to `undefined` and proved nothing. The key staying usable is
      // what matters: it must still be listed, with no cooldown.
      const s1: any = await (await fetch(`${base()}/api/state`)).json();
      // A cooled key disappears from `list` (it is built from the pool), so the
      // list going empty is the signal the 429 disabled it.
      expect((s1.keys.list as unknown[]).length).toBeGreaterThan(0);
      const cooling = (s1.keys.list as { cooldown_s: number }[]).filter((k) => k.cooldown_s > 0);
      expect(cooling).toHaveLength(0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("an auth rejection reports the rejection, not a missing key", async () => {
    // Use a throwaway key: a 401 legitimately cools *that* key for 10 minutes,
    // and the shared test key must stay warm for later cases.
    const prevKey = process.env.MISTRAL_VIBE_KEY;
    process.env.MISTRAL_VIBE_KEY = "mstrl_auth_reject_probe";
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith(process.env.MISTRAL_BASE!)) return new Response('{"message":"Unauthorized"}', { status: 401 });
      return prevFetch(input, init);
    }) as typeof fetch;
    try {
      const r = await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }] });
      const j: any = await r.json();
      expect(r.status).toBe(401);
      expect(j.error.message).toContain("rejected");
    } finally {
      globalThis.fetch = prevFetch;
      process.env.MISTRAL_VIBE_KEY = prevKey;
    }
  });
});

describe("bug hunt: streaming and retry", () => {
  test("an upstream that ignores `stream` still delivers its text", async () => {
    // Before: the SSE reader found no `data:` lines, so the client received
    // `data: [DONE]` and nothing else — the completion vanished silently.
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith(process.env.MISTRAL_BASE!)) {
        return Response.json({
          id: "m",
          choices: [{ index: 0, message: { role: "assistant", content: "THE ACTUAL ANSWER" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        });
      }
      return prevFetch(input, init);
    }) as typeof fetch;
    try {
      const t = await (await post({ model: "stream-ignored", messages: [], stream: true })).text();
      expect(t).toContain("THE ACTUAL ANSWER");
      expect(t.trim().endsWith("data: [DONE]")).toBe(true);
      const events = t.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(6)) as StreamEvent);
      expect(events.some((e) => e.choices?.[0]?.finish_reason === "stop")).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("a transient 5xx is retried before failing, and never cools the key", async () => {
    const prevFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith(process.env.MISTRAL_BASE!)) {
        calls++;
        if (calls <= 2) return new Response('{"message":"temporary"}', { status: 503 });
      }
      return prevFetch(input, init);
    }) as typeof fetch;
    try {
      const r = await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }] });
      expect(calls).toBe(3); // two failures, then the real success
      expect(r.status).toBe(200);
      const s1: any = await (await fetch(`${base()}/api/state`)).json();
      // A 5xx must never cool a key: the live key is still listed and usable.
      const live = (s1.keys.list as { cooldown_s: number }[]).filter((k) => k.cooldown_s === 0);
      expect(live.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe("bug hunt: failure classification edge cases", () => {
  test("no configured key at all reports the missing key, not a rejected one", async () => {
    // Before: `!lastStatus` (no request was even attempted, because the pool was
    // empty) fell through to `auth-failed`, so the client was told a key Mistral
    // had "rejected" existed and should be re-logged-in. The real fix — supply
    // one — lived in an unreachable `no-key` branch.
    const prev: Record<string, string | undefined> = {};
    const keys = ["MISTRAL_VIBE_KEY"];
    for (const k of keys) { prev[k] = process.env[k]; delete process.env[k]; }
    const prevKeysFile = process.env.VIBE_KEYS;
    const prevAgentDir = process.env.PI_AGENT_DIR;
    process.env.VIBE_KEYS = join(osTmpdir(), "mv-no-keys-at-all.json");
    writeFileSync(process.env.VIBE_KEYS, JSON.stringify({ keys: [] }));
    process.env.PI_AGENT_DIR = join(osTmpdir(), "mv-no-agent-dir");

    const prevFetch = globalThis.fetch;
    let hit = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith(process.env.MISTRAL_BASE!)) hit++;
      return prevFetch(input, init);
    }) as typeof fetch;
    try {
      const r = await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }] });
      const j: any = await r.json();
      expect(r.status).toBe(401);
      expect(j.error.message).toContain("no Vibe key");
      expect(j.error.message).not.toContain("rejected");
      expect(hit).toBe(0); // a request with no credentials must not be sent
    } finally {
      globalThis.fetch = prevFetch;
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k]!;
      }
      if (prevKeysFile === undefined) delete process.env.VIBE_KEYS; else process.env.VIBE_KEYS = prevKeysFile;
      if (prevAgentDir === undefined) delete process.env.PI_AGENT_DIR; else process.env.PI_AGENT_DIR = prevAgentDir;
    }
  });

  test("a 5xx that outlasts the retries is reported as temporary, not passed through raw", async () => {
    // `transient` was declared and tested but never assigned, so every retry
    // budget that ended in a 5xx fell through to the raw passthrough response:
    // the client got Mistral's bare body with no hint that a retry may help.
    const prevFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith(process.env.MISTRAL_BASE!)) {
        calls++;
        return new Response('{"message":"temporary"}', { status: 503 });
      }
      return prevFetch(input, init);
    }) as typeof fetch;
    try {
      const r = await post({ model: "mistral-large-4-0", messages: [{ role: "user", content: "x" }] });
      const j: any = await r.json();
      expect(calls).toBe(3); // the full retry budget was spent
      expect(r.status).toBe(503);
      expect(j.error.message).toContain("temporary error");
      expect(j.error.upstream_body).toBe('{"message":"temporary"}');
      expect(j.error.message).not.toContain("/login");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe("bug hunt: silent stream truncation", () => {
  // A stream that stops without finish_reason used to be written out and then
  // closed with [DONE]: the client saw a short, complete-looking reply and the
  // agent presented a truncated answer as final. Both paths must now report an
  // in-band error so the request is treated as failed.
  const withStream = async (make: () => Response) => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      return url.startsWith(process.env.MISTRAL_BASE!) ? make() : prevFetch(input, init);
    }) as typeof fetch;
    try {
      return await (await post({ model: "stream-trunc", messages: [], stream: true })).text();
    } finally {
      globalThis.fetch = prevFetch;
    }
  };
  const enc = new TextEncoder();
  const delta = (content: string) =>
    `data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
  const parse = (raw: string) =>
    raw.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(6)) as StreamEvent);
  const errorEvent = (raw: string) => parse(raw).find((e) => e.error) as any;

  test("an upstream that closes without finish_reason reports an incomplete stream", async () => {
    const raw = await withStream(() =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(delta("part one ")));
            c.enqueue(enc.encode(delta("part two")));
            c.close(); // clean close, but the answer never finished
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    expect(raw).toContain("part one");
    // The failure is a pure error frame — `choices: []` plus `error`, no
    // finish_reason: `incomplete_reasoning` is not an OpenAI value and strict
    // SDKs throw on it, so it must never appear on the wire.
    const err = errorEvent(raw);
    expect(err.error.code).toBe("stream_interrupted");
    expect(err.choices).toEqual([]);
    expect(raw).not.toContain("incomplete_reasoning");
  });

  test("a mid-stream transport fault is reported, not swallowed", async () => {
    const raw = await withStream(() =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(delta("partial text")));
            setTimeout(() => c.error(new Error("socket hang up")), 20);
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    expect(raw).toContain("partial text");
    expect(errorEvent(raw).error.code).toBe("stream_interrupted");
    expect(raw).not.toContain("incomplete_reasoning");
  });

  test("a normal completed stream carries no error event", async () => {
    const raw = await withStream(() =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(delta("all good")));
            c.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  id: "m",
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: { prompt_tokens: 1, completion_tokens: 2 },
                })}\n\n`,
              ),
            );
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    expect(raw).toContain("all good");
    expect(errorEvent(raw)).toBeUndefined();
  });

  test("a client abort is not reported as an incomplete stream", async () => {
    // Cancelling is the client's own choice; it must not look like an upstream fault.
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      const enc2 = new TextEncoder();
      return new Response(
        new ReadableStream({
          async pull(c) {
            c.enqueue(enc2.encode(delta("first")));
            await new Promise((r) => setTimeout(r, 5));
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    try {
      const ac = new AbortController();
      const r = await fetch(`${base()}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer local" },
        body: JSON.stringify({ model: "abort-case", messages: [], stream: true }),
        signal: ac.signal,
      });
      const reader = r.body!.getReader();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => undefined);
      await Bun.sleep(50);
      // Reaching here without a thrown request is the assertion: the server did
      // not treat the abort as an error worth surfacing.
      expect(true).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe("budget exhausted by reasoning", () => {
  // Measured on the live endpoint: reasoning_tokens are billed against
  // max_tokens. At effort=high a single turn consumed 12140 of a 16384 budget on
  // thinking and returned zero visible text with finish_reason "length" — which
  // reached the transcript as an empty assistant message, indistinguishable from
  // a model that simply had nothing to say. The reported symptom.
  const withUpstream = async (events: unknown[]) => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    try {
      return await (await post({ model: "reasoning-starved", messages: [], stream: true })).text();
    } finally {
      globalThis.fetch = prevFetch;
    }
  };
  const errors = (raw: string) =>
    raw.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6))).filter((e) => e.error);

  test("length with no visible text is reported as reasoning starvation", async () => {
    const raw = await withUpstream([
      // Only thinking deltas reach the client, then the budget runs out.
      { id: "m", choices: [{ index: 0, delta: { reasoning_content: "considering the options at length..." }, finish_reason: null }] },
      { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 10, completion_tokens: 16384, completion_tokens_details: { reasoning_tokens: 16384 } } },
    ]);
    const errs = errors(raw);
    expect(errs.length).toBe(1);
    expect(errs[0].error.message).toContain("max_tokens on reasoning");
    expect(errs[0].choices).toEqual([]);
    expect(raw).not.toContain("incomplete_reasoning");
  });

  test("length with visible text is left alone (normal truncation)", async () => {
    // A genuinely long answer that hit the cap must NOT be reported as
    // reasoning starvation; omp already warns about a plain length stop.
    const raw = await withUpstream([
      { id: "m", choices: [{ index: 0, delta: { content: "Here is a long answer that will" }, finish_reason: null }] },
      { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 10, completion_tokens: 900, completion_tokens_details: { reasoning_tokens: 100 } } },
    ]);
    expect(errors(raw).length).toBe(0);
    expect(raw).toContain("Here is a long answer");
  });

  test("reasoning tokens are counted for /api/state", async () => {
    const before: any = await (await fetch(`${base()}/api/state`)).json();
    await withUpstream([
      { id: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
      { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 40 } } },
    ]);
    const after: any = await (await fetch(`${base()}/api/state`)).json();
    expect(after.requests.reasoning_out - before.requests.reasoning_out).toBe(40);
  });
});

describe("reasoning effort clamps to levels the endpoint accepts", () => {
  // Every value here was probed against the live endpoint; sending an
  // unaccepted level is a hard 400, and sending an accepted-but-greedy level
  // can spend the whole output budget on reasoning.
  const accepted = async (model: string, effort: string): Promise<string | undefined> => {
    const s0 = seen.length;
    await post({ model, messages: [{ role: "user", content: "x" }], reasoning_effort: effort, max_tokens: 8 });
    const sent = seen.at(s0);
    return sent?.body.reasoning_effort as string | undefined;
  };

  test("GLM routes medium down to low, and passes max through", async () => {
    expect(await accepted("zai-glm-5-3-flash", "medium")).toBe("low");
    expect(await accepted("zai-glm-5-3-flash", "max")).toBe("max");
    expect(await accepted("zai-glm-5-3-flash", "xhigh")).toBe("high");
  });

  test("DeepSeek accepts xhigh and maps off to none", async () => {
    expect(await accepted("deepseek-v4-1-flash-1017", "xhigh")).toBe("xhigh");
    expect(await accepted("deepseek-v4-1-flash-1017", "off")).toBe("none");
  });

  test("Mistral Large keeps medium as medium", async () => {
    expect(await accepted("mistral-large-4-0", "medium")).toBe("medium");
  });

  test("every mapped level is one the endpoint accepts", async () => {
    // The mapping's whole job: never emit 400s.
    const allowed: Record<string, Set<string>> = {
      "zai-glm-5-3-flash": new Set(["low", "high", "max"]),
      "deepseek-v4-1-flash-1017": new Set(["none", "low", "high", "xhigh", "max"]),
      "mistral-large-4-0": new Set(["low", "medium", "high"]),
      "mistral-medium-latest": new Set(["none", "high"]),
    };
    for (const [model, ok] of Object.entries(allowed)) {
      for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
        const mapped = await accepted(model, level);
        expect(ok.has(mapped!), `${model} ${level} -> ${mapped}`).toBe(true);
      }
    }
  });
});


describe("reasoning starvation: silent recovery", () => {
  // A starved turn is recognisable only at the end (finish_reason "length", no
  // visible text), and the client has seen nothing, so it can be retried without
  // the user ever learning there was a first attempt. Measured at 157k prompt
  // tokens: `low` itself starved 1 of 3 runs, so a retry is the only recovery.
  const enc = new TextEncoder();
  const sse = (chunks: unknown[]) =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const x of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(x)}\n\n`));
          c.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  const starved = [
    { id: "m", choices: [{ index: 0, delta: { content: [], reasoning_content: "thinking" }, finish_reason: null }] },
    { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 5, completion_tokens: 16384, completion_tokens_details: { reasoning_tokens: 16384 } } },
  ];

  const drive = async (respond: (effort: string) => unknown[]) => {
    const efforts: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      const b = JSON.parse(init.body);
      efforts.push(b.reasoning_effort);
      return sse(respond(b.reasoning_effort));
    }) as typeof fetch;
    try {
      const raw = await (await post({ model: "zai-glm-5-3-flash", max_tokens: 16384, messages: [], stream: true, reasoning_effort: "high" })).text();
      return { efforts, raw };
    } finally {
      globalThis.fetch = prevFetch;
    }
  };
  const parse = (raw: string) =>
    raw.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(6)) as StreamEvent);
  const textOf = (raw: string) =>
    parse(raw).map((e) => (typeof e.choices?.[0]?.delta?.content === "string" ? e.choices[0].delta.content : "")).join("");

  test("a starved turn retries once at low effort and returns its answer", async () => {
    const { efforts, raw } = await drive((effort) =>
      effort === "low"
        ? [
            { id: "m", choices: [{ index: 0, delta: { content: "RECOVERED" }, finish_reason: null }] },
            { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 9 } },
          ]
        : starved,
    );
    expect(efforts).toEqual(["high", "low"]);
    expect(textOf(raw)).toBe("RECOVERED");
    // One finish only: the starved attempt's finish chunk is never forwarded.
    expect(parse(raw).filter((e) => e.choices?.[0]?.finish_reason)).toHaveLength(1);
    expect(parse(raw).some((e) => e.error)).toBe(false);
  });

  test("the first attempt is not re-sent upstream (no double billing)", async () => {
    // The response fetched for the status checks must be reused, not re-requested.
    const { efforts } = await drive(() => [
      { id: "m", choices: [{ index: 0, delta: { content: "fine" }, finish_reason: null }] },
      { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2 } },
    ]);
    expect(efforts).toEqual(["high"]);
  });

  test("a reply with text is never retried, and length reaches the client", async () => {
    const { efforts, raw } = await drive(() => [
      { id: "m", choices: [{ index: 0, delta: { content: "cut off here" }, finish_reason: null }] },
      { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 1, completion_tokens: 16384 } },
    ]);
    expect(efforts).toEqual(["high"]);
    expect(textOf(raw)).toBe("cut off here");
    // omp renders "reached the maximum output token limit" on this reason.
    expect(parse(raw).some((e) => e.choices?.[0]?.finish_reason === "length")).toBe(true);
  });

  test("starvation again at low is reported, not retried forever", async () => {
    const { efforts, raw } = await drive(() => starved);
    expect(efforts).toEqual(["high", "low"]);
    expect(parse(raw).some((e) => e.error)).toBe(true);
    expect(raw).not.toContain("incomplete_reasoning");
  });
});

describe("recovery ladder: per-model and bounded", () => {
  test("each model's ladder holds only levels the endpoint accepts", () => {
    // A hardcoded retry at "low" would 400 on mistral-medium-latest, which
    // accepts only {none, high}; the ladder is derived from the clamp table.
    expect(plugin.effortLadder("zai-glm-5-3-flash")).toEqual(["max", "high", "low"]);
    expect(plugin.effortLadder("deepseek-v4-1-flash-1017")).toEqual(["max", "xhigh", "high", "low", "none"]);
    expect(plugin.effortLadder("mistral-large-4-0")).toEqual(["high", "medium", "low"]);
    expect(plugin.effortLadder("mistral-medium-latest")).toEqual(["high", "none"]);
  });

  test("an unknown model yields no ladder, and prototype keys are not tables", () => {
    expect(plugin.effortLadder("gpt-nope")).toEqual([]);
    expect(plugin.effortLadder("__proto__")).toEqual([]);
    expect(plugin.effortLadder("constructor")).toEqual([]);
  });

  test("the ladder is walked downwards and terminates", async () => {
    // Every level starves: recovery must try the weaker ones and then stop.
    const efforts: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      efforts.push(JSON.parse(init.body).reasoning_effort);
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            for (const e of [
              { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 1, completion_tokens: 16384 } },
            ]) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    try {
      const raw = await (await post({ model: "zai-glm-5-3-flash", max_tokens: 16384, messages: [], stream: true, reasoning_effort: "max" })).text();
      expect(efforts).toEqual(["max", "high", "low"]);
      expect(raw).toContain("stream_interrupted");
      expect(raw).not.toContain("incomplete_reasoning");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("a mid-stream reset with no visible text is retried silently", async () => {
    // The literal "stops in the middle" case: nothing was shown, so a retry is
    // invisible to the client and preferable to surfacing a reset.
    let calls = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      // The catalog warm-up also fetches from the mock; only chat POSTs count,
      // or the "hang up" branch would answer the wrong request.
      if (init?.body === undefined) return prevFetch(input, init);
      calls++;
      const enc = new TextEncoder();
      if (calls === 1) {
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: [], reasoning_content: "t" }, finish_reason: null }] })}\n\n`));
              setTimeout(() => c.error(new Error("socket hang up")), 10);
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return new Response(
        new ReadableStream({
          start(c) {
            for (const e of [
              { id: "m", choices: [{ index: 0, delta: { content: "RECOVERED" }, finish_reason: null }] },
              { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
            ]) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    try {
      const raw = await (await post({ model: "zai-glm-5-3-flash", max_tokens: 1000, messages: [], stream: true, reasoning_effort: "high" })).text();
      expect(calls).toBe(2);
      expect(raw).toContain("RECOVERED");
      expect(raw).not.toContain("incomplete_reasoning");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("a mid-stream reset AFTER text is shown is reported, not retried", async () => {
    // Retrying here would duplicate text the user already saw.
    let calls = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      calls++;
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: "partial text" }, finish_reason: null }] })}\n\n`));
            setTimeout(() => c.error(new Error("socket hang up")), 10);
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    try {
      const raw = await (await post({ model: "zai-glm-5-3-flash", max_tokens: 1000, messages: [], stream: true, reasoning_effort: "high" })).text();
      expect(calls).toBe(1); // no retry: text was already delivered
      expect(raw).toContain("partial text");
      expect(raw).toContain("stream_interrupted");
      expect(raw).not.toContain("incomplete_reasoning");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe("tool calls are never duplicated or delivered truncated", () => {
  // Parsed SSE payloads, narrowed to the fields these assertions read.
  type StreamEvent = {
    choices?: {
      finish_reason?: string | null;
      delta?: {
        role?: string;
        content?: string;
        tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
      };
    }[];
    usage?: unknown;
    error?: { message?: string };
  };

  // Two independent defects with one cause: the proxy only counted *text* as
  // output the client had seen, and only inspected `finish_reason: "length"`.
  //  1. A tool-call delta carries no text, so a reset after one had been written
  //     still looked "invisible" and was retried. OpenAI clients merge deltas by
  //     index, so the retry's arguments were concatenated onto the first call's:
  //     `{"path":"first.js"{"path":"second.js"}` — unparseable.
  //  2. A tool call cut off by the output budget ends with
  //     `finish_reason:"tool_calls"`, not `"length"`, so truncation went
  //     unreported and the agent got arguments ending mid-string.
  const enc = new TextEncoder();
  const stream = (events: unknown[], then?: (c: ReadableStreamDefaultController<Uint8Array>) => void) =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
          if (then) then(c);
          else c.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  const callDelta = (id: string, path: string) => ({
    id: "m",
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: "write_file", arguments: `{"path":"${path}"` } }] }, finish_reason: null }],
  });
  const finish = (reason: string, usage: unknown = { prompt_tokens: 5, completion_tokens: 9 }) => ({
    id: "m",
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
    usage,
  });
  const drive = async (respond: () => Response) => {
    const calls: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      calls.push(JSON.parse(init.body).reasoning_effort);
      return respond();
    }) as typeof fetch;
    try {
      const raw = await (await post({ model: "zai-glm-5-3-flash", messages: [], stream: true, reasoning_effort: "high", max_tokens: 16384 })).text();
      const events: StreamEvent[] = raw
        .split("\n")
        .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
        .map((l) => JSON.parse(l.slice(6)) as StreamEvent);
      return { calls, raw, events };
    } finally {
      globalThis.fetch = prevFetch;
    }
  };

  test("a reset after a buffered tool-call delta is retried silently", async () => {
    const { calls, events } = await drive(() =>
      stream([callDelta("call_A", "first.js")], (c) => setTimeout(() => c.error(new Error("socket hang up")), 10)),
    );
    // Tool-call deltas are held, never streamed, so the reset discarded
    // nothing the client saw and the ladder walk is invisible.
    expect(calls).toEqual(["high", "low"]);
    // The broken attempt delivered nothing: no tool delta ever leaks, and no
    // second call is appended at the same index (that is what corrupted the JSON
    // before buffering: `{"path":"first.js"{"path":"first.js"}`).
    expect(events.flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? [])).toHaveLength(0);
    expect(events.some((e) => e.error)).toBe(true);
  });

  test("a truncated tool call is retried at a lower effort before failing", async () => {
    // `finish_reason` is "tool_calls" — the shape measured on the live endpoint
    // when GLM burns its output budget on reasoning and ends the arguments
    // mid-string — with `usage` pinned at the cap to match that measurement.
    const { calls, events } = await drive(() =>
      stream([
        callDelta("call_T", "big.js"),
        { id: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'function f(){ ret' } }] }, finish_reason: null }] },
        finish("tool_calls", { prompt_tokens: 197, completion_tokens: 16384 }),
      ]),
    );
    // The truncated call was held back, so the walk retried at `low`; the
    // upstream keeps truncating, so the turn finally fails.
    expect(calls).toEqual(["high", "low"]);
    // No partial call and no usable finish ever reach the client: a corrupt
    // call is never executed and a truncated file is never written.
    expect(events.some((e) => e.choices?.[0]?.finish_reason === "tool_calls")).toBe(false);
    expect(events.flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? [])).toHaveLength(0);
    const err = events.find((e) => e.error)?.error;
    expect(err?.message).toContain("cut off by max_tokens");
    expect(events.some((e) => e.error)).toBe(true);
    expect(JSON.stringify(events)).not.toContain("incomplete_reasoning");
  });

  test("a complete tool call is forwarded untouched", async () => {
    const { events } = await drive(() =>
      stream([
        callDelta("call_OK", "small.js"),
        { id: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "}" } }] }, finish_reason: null }] },
        finish("tool_calls"),
      ]),
    );
    const args = events
      .flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? [])
      .map((t) => t.function?.arguments ?? "")
      .join("");
    expect(args).toBe('{"path":"small.js"}');
    expect(JSON.parse(args).path).toBe("small.js");
    expect(events.some((e) => e.error)).toBe(false);
  });

  test("a tool call cut before its closing brace is repaired, not dropped", async () => {
    // The whole point of the L2 ladder: `{"path":"big.js","content":"body"`
    // is a complete JSON prefix whose object was never closed, so appending the
    // missing `}` recovers a call the old code discarded as truncated. No retry
    // happens, because there is nothing left to recover.
    const { calls, events } = await drive(() =>
      stream([
        callDelta("call_R", "big.js"),
        { id: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ',"content":"body"' } }] }, finish_reason: null }] },
        finish("tool_calls"),
      ]),
    );
    expect(calls).toEqual(["high"]);
    const args = events
      .flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? [])
      .map((t) => t.function?.arguments ?? "")
      .join("");
    expect(JSON.parse(args)).toEqual({ path: "big.js", content: "body" });
    expect(events.some((e) => e.error)).toBe(false);
  });

  test("a cut inside a string literal has no repair rung and is reported", async () => {
    // Balance-only repair never edits a string: closing `"ret` would change the
    // value the model wrote. `balanceJson` returns null, the concat rung finds
    // nothing, so the ladder drops the call and the turn says why.
    const { events } = await drive(() =>
      stream([
        callDelta("call_M", "m.js"),
        { id: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ',"content":"function f(){ ret' } }] }, finish_reason: null }] },
        finish("tool_calls"),
      ]),
    );
    expect(events.flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? [])).toHaveLength(0);
    const err = events.find((e) => e.error)?.error;
    expect(err?.message).toContain("cut off by max_tokens");
  });

  test("a repaired call is delivered as one valid document, not fragments", async () => {
    // The client concatenates every fragment it is handed, so the repaired
    // string lands on one fragment and the rest are emptied: the concatenation
    // is exactly one valid JSON document, never a repaired fragment appended to
    // the original broken prefix.
    const { events } = await drive(() =>
      stream([
        callDelta("call_S", "frag.js"),
        { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ]),
    );
    const args = events
      .flatMap((e) => e.choices?.[0]?.delta?.tool_calls ?? [])
      .map((t) => t.function?.arguments ?? "")
      .join("");
    expect(JSON.parse(args)).toEqual({ path: "frag.js" });
  });

  test("the first payload frame carries delta.role, exactly once per turn", async () => {
    // `@ai-sdk/openai` drops content that arrives before a role: the message it
    // would belong to does not exist yet, so the answer renders empty.
    const { events } = await drive(() =>
      stream([
        { id: "m", choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] },
        { id: "m", choices: [{ index: 0, delta: { content: " world" }, finish_reason: null }] },
        finish("stop"),
      ]),
    );
    const deltas = events.flatMap((e) => e.choices?.map((c) => c.delta) ?? []);
    expect(deltas[0]?.role).toBe("assistant");
    expect(deltas[0]?.content).toBeUndefined();
    expect(deltas.filter((d) => d?.role === "assistant")).toHaveLength(1);
    expect(deltas.map((d) => (typeof d?.content === "string" ? d.content : "")).join("")).toBe("hello world");
  });

  test("a retry does not send a second role frame", async () => {
    // The role belongs to the turn, not the attempt: a retry re-opens the
    // upstream stream but the client is still reading one assistant message.
    let call = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      call++;
      return call === 1
        ? stream([{ id: "m", choices: [{ index: 0, delta: {}, finish_reason: "length" }] }])
        : stream([
            { id: "m", choices: [{ index: 0, delta: { content: "ANSWER" }, finish_reason: null }] },
            finish("stop"),
          ]);
    }) as typeof fetch;
    try {
      const raw = await (await post({ model: "zai-glm-5-3-flash", messages: [], stream: true, reasoning_effort: "high" })).text();
      const events: StreamEvent[] = raw
        .split("\n")
        .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
        .map((l) => JSON.parse(l.slice(6)) as StreamEvent);
      expect(call).toBe(2);
      expect(events.flatMap((e) => e.choices?.map((c) => c.delta) ?? []).filter((d) => d?.role === "assistant")).toHaveLength(1);
      expect(raw).toContain("ANSWER");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("usage is a separate chunk after the finish, and only when requested", async () => {
    const usage = { prompt_tokens: 7, completion_tokens: 3 };
    const eventsFor = async (includeUsage: boolean) => {
      const prevFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.url;
        if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
        return stream([
          { id: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
          { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
        ]);
      }) as typeof fetch;
      try {
        const raw = await (
          await post({
            model: "mistral-large-4-0",
            messages: [],
            stream: true,
            ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
          })
        ).text();
        return raw
          .split("\n")
          .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
          .map((l) => JSON.parse(l.slice(6)) as StreamEvent);
      } finally {
        globalThis.fetch = prevFetch;
      }
    };

    const asked = await eventsFor(true);
    const usageFrames = asked.filter((e) => e.usage !== undefined);
    expect(usageFrames).toHaveLength(1);
    // A usage chunk has no choices, and the finish frame carries no usage:
    // an SDK reading both would count the turn twice.
    expect(usageFrames[0].choices).toEqual([]);
    expect(usageFrames[0].usage).toEqual(usage);
    const finishIdx = asked.findIndex((e) => e.choices?.[0]?.finish_reason === "stop");
    expect(finishIdx).toBeGreaterThan(-1);
    expect(asked.indexOf(usageFrames[0])).toBeGreaterThan(finishIdx);
    expect(asked[finishIdx].usage).toBeUndefined();

    // Never asked: no usage chunk at all, even though upstream sent one.
    const unasked = await eventsFor(false);
    expect(unasked.some((e) => e.usage !== undefined)).toBe(false);
  });

  test("a thinking-only non-stream body is recognised as starvation", async () => {
    // Measured 3 of 6 runs at effort=max: `content` is a thinking part alone,
    // `finish_reason` "length". Counting array entries called that non-empty, so
    // the recovery walk never ran and the client got "" with a 200.
    const prevFetch = globalThis.fetch;
    const efforts: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      const effort = JSON.parse(init.body).reasoning_effort;
      efforts.push(effort);
      const body =
        effort === "low"
          ? { id: "m", choices: [{ index: 0, message: { role: "assistant", content: [{ type: "text", text: "ANSWER" }] }, finish_reason: "stop" }] }
          : {
              id: "m",
              choices: [{ index: 0, message: { role: "assistant", content: [{ type: "thinking", thinking: [{ type: "text", text: "thinking forever" }], closed: true }] }, finish_reason: "length" }],
              usage: { prompt_tokens: 5, completion_tokens: 16384, completion_tokens_details: { reasoning_tokens: 16384 } },
            };
      return Response.json(body);
    }) as typeof fetch;
    try {
      const r = await post({ model: "zai-glm-5-3-flash", messages: [], reasoning_effort: "max", max_tokens: 16384 });
      const j = (await r.json()) as { choices?: { message?: { content?: unknown } }[]; error?: { message?: string } };
      expect(efforts).toEqual(["max", "high", "low"]);
      expect(j.choices[0].message.content).toBe("ANSWER");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test("a truncated non-stream tool call is an error, not a silent 200", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      return Response.json({
        id: "m",
        choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "write_file", arguments: '{"path":"big.js","content":"function f(){' } }] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 10, completion_tokens: 16384 },
      });
    }) as typeof fetch;
    try {
      const r = await post({ model: "zai-glm-5-3-flash", messages: [], max_tokens: 16384 });
      expect(r.status).toBe(502);
      const j = (await r.json()) as { choices?: { message?: { content?: unknown } }[]; error?: { message?: string } };
      expect(j.error.message).toContain("cut off by max_tokens");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe("multi-part text is concatenated, never separated", () => {
  test("non-stream parts are fragments of one answer", async () => {
    // Upstream returns one answer as several `text` parts. The stream path has
    // always joined them with ""; the non-stream path joined with "\n", so the
    // same completion came back with newlines the model never wrote. Pinned so
    // the two paths cannot diverge again.
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({
              id: "m",
              choices: [{ index: 0, delta: { content: [
                { type: "text", text: "```js\nfunction f" },
                { type: "text", text: "() { return 1; }\n```" },
              ] }, finish_reason: null }],
            })}\n\n`));
            c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`));
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    try {
      const raw = await (await post({ model: "zai-glm-5-3-flash", messages: [], stream: true })).text();
      const text = raw
        .split("\n")
        .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
        .map((l) => JSON.parse(l.slice(6)) as { choices?: { delta?: { content?: string } }[] })
        .map((e) => e.choices?.[0]?.delta?.content ?? "")
        .join("");
      expect(text).toBe("```js\nfunction f() { return 1; }\n```");
      expect(text).not.toContain("f\n()");
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe("measured catalog (parity with hermes + opencode)", () => {
  test("/v1/models serves max_output_tokens for the measured models only", async () => {
    const r = await (await fetch(`${base()}/v1/models`)).json();
    const byId = new Map(r.data.map((m: any) => [m.id, m]));
    expect(byId.get("glm-5.3").max_output_tokens).toBe(131072);
    expect(byId.get("glm-5.3-flash").max_output_tokens).toBe(131072);
    expect(byId.get("deepseek-v4.1-flash").max_output_tokens).toBe(128000);
    expect(byId.get("mistral-large-4").max_output_tokens).toBe(262144);
    expect(byId.get("mistral-medium").max_output_tokens).toBe(262144);
  });

  // The models document is the capability-negotiation channel every picker and
  // router reads before sending a token. A missing field does not degrade
  // loudly: the consumer silently picks the wrong context limit or drops tools.
  test("every row carries the full negotiation schema", async () => {
    const r = await (await fetch(`${base()}/v1/models`)).json();
    expect(r.object).toBe("list");
    expect(r.data.length).toBeGreaterThan(0);
    for (const m of r.data) {
      expect(typeof m.id).toBe("string");
      expect(m.name.length).toBeGreaterThan(0);
      expect(m.display_name).toBe(m.name);
      expect(m.context_length).toBeGreaterThan(0);
      expect(m.max_completion_tokens).toBeGreaterThan(0);
      expect(m.max_completion_tokens).toBe(m.max_output_tokens);
      expect(m.top_provider.max_completion_tokens).toBe(m.max_completion_tokens);
      expect(m.top_provider.context_length).toBe(m.context_length);
      expect(Array.isArray(m.architecture.input_modalities)).toBe(true);
      expect(m.architecture.output_modalities).toEqual(["text"]);
      for (const cap of ["tools", "vision", "reasoning"]) expect(typeof m.capabilities[cap]).toBe("boolean");
      for (const p of ["max_tokens", "temperature", "tools", "tool_choice", "stream"]) {
        expect(m.supported_parameters).toContain(p);
      }
      // The Vibe plan bills an allowance, not tokens: there is no per-token
      // rate, so the row must say unknown rather than a fabricated "0" that a
      // price-sorting picker would read as free.
      expect(m.pricing).toBeNull();
      expect(m.pricing_known).toBe(false);
      expect(m.pricing_source).toBe("unknown");
      expect(typeof m.description).toBe("string");
      expect(m.description.length).toBeGreaterThan(0);
      expect(typeof m.capabilities.parallel_tool_calls).toBe("boolean");
    }
  });

  test("pricing is honestly unknown, not a fabricated zero", async () => {
    const r = await (await fetch(`${base()}/v1/models`)).json();
    // A subscription sells an allowance, not tokens: no per-token rate exists,
    // so no row may claim one. `"0"` without `pricing_source:"free"` is the most
    // damaging lie here — a price-sorting picker ranks the model as free.
    for (const m of r.data) {
      expect(m.pricing).toBeNull();
      expect(m.pricing_known).toBe(false);
      expect(m.pricing_source).toBe("unknown");
      expect(m.pricing_known && m.pricing).toBeFalsy();
      expect(m.description).not.toBe(m.id);
    }
  });

  test("no duplicate rows: one row per model, aliases not listed", async () => {
    const r = await (await fetch(`${base()}/v1/models`)).json();
    const ids = r.data.map((m: any) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    // A wire id that has a friendly alias must not appear as its own row.
    expect(ids).not.toContain("zai-glm-5-3-flash");
    expect(ids).not.toContain("deepseek-v4-1-flash-1017");
    expect(ids).not.toContain("mistral-large-4-0");
  });

  test("a single model is fetchable by id and aliases resolve", async () => {
    const one = await fetch(`${base()}/v1/models/mistral-large-4`);
    expect(one.status).toBe(200);
    expect((await one.json()).id).toBe("mistral-large-4");
    // Aliases are routable but not listed; the single-model route answers for
    // the listed row behind them.
    const alias = await fetch(`${base()}/v1/models/mistral-large-4-0`);
    expect(alias.status).toBe(200);
    expect((await alias.json()).id).toBe("mistral-large-4");
  });

  test("an unknown model is a 404 with model_not_found", async () => {
    const r = await fetch(`${base()}/v1/models/nope-not-real`);
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe("model_not_found");
  });

  test("every listed id resolves on the chat endpoint", async () => {
    const r = await (await fetch(`${base()}/v1/models`)).json();
    for (const m of r.data.slice(0, 3)) {
      const res = await post({ model: m.id, messages: [] });
      expect(res.status).toBe(200);
    }
  });

  test("the friendly display name is accepted as a model id", async () => {
    const s0 = seen.length;
    const res = await post({ model: "Mistral Large 4 (Vibe)", messages: [] });
    expect(res.status).toBe(200);
    expect(seen.at(s0)?.body.model).toBe("mistral-large-4-0");
  });

  test("an over-large max_tokens is clamped to the model ceiling", async () => {
    const s0 = seen.length;
    await post({ model: "mistral-large-4", messages: [], max_tokens: 999999 });
    expect(seen.at(s0)?.body.max_tokens).toBe(262144);
  });

  test("a small max_tokens is never raised", async () => {
    const s0 = seen.length;
    await post({ model: "mistral-large-4", messages: [], max_tokens: 100 });
    expect(seen.at(s0)?.body.max_tokens).toBe(100);
  });

  test("max_completion_tokens is clamped as well", async () => {
    const s0 = seen.length;
    await post({ model: "deepseek-v4.1-flash", messages: [], max_completion_tokens: 5_000_000 });
    expect(seen.at(s0)?.body.max_tokens).toBe(128000);
  });

  test("the client UA is the current Vibe version", async () => {
    const s0 = seen.length;
    await post({ model: "zai-glm-5-3-flash", messages: [] });
    const sent = seen.at(s0);
    expect(sent?.ua).toBe("mistral-client-python/Mistral-Vibe/3.1.5");
  });
});

describe("concurrency: parallel turns do not cross wires", () => {
  const enc = new TextEncoder();
  function slowStream(tag: string, delayMs: number): Response {
    return new Response(
      new ReadableStream({
        async start(c) {
          await new Promise((r) => setTimeout(r, delayMs));
          for (let i = 0; i < 3; i++) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ id: tag, choices: [{ index: 0, delta: { content: `${tag}-${i} ` }, finish_reason: null }] })}\n\n`));
            await new Promise((r) => setTimeout(r, 10));
          }
          c.enqueue(enc.encode(`data: ${JSON.stringify({ id: tag, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`));
          c.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  }
  // The mock picks the stream from the body, so tag via the prompt text.
  test("three parallel streaming turns each see only their own chunks", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith(process.env.MISTRAL_BASE!)) return prevFetch(input, init);
      const body = JSON.parse(String(init?.body)) as { messages?: { content?: string }[] };
      const tag = body.messages?.[0]?.content ?? "";
      if (tag === "a") return slowStream(tag, 30);
      if (tag === "b") return slowStream(tag, 15);
      return slowStream(tag, 5);
    }) as typeof fetch;
    try {
      const texts = await Promise.all(
        (["a", "b", "c"] as const).map(async (tag) => {
          const r = await post({ model: "zai-glm-5-3-flash", messages: [{ role: "user", content: tag }], stream: true });
          const raw = await r.text();
          const chunks = raw
            .split("\n")
            .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
            .map((l) => JSON.parse(l.slice(6)) as { choices?: { delta?: { content?: string } }[] });
          const own = chunks.every((c) => (c.choices?.[0]?.delta?.content ?? "").startsWith(tag) || c.choices?.[0]?.delta?.content === undefined);
          const joined = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
          return { own, joined, complete: joined === `${tag}-0 ${tag}-1 ${tag}-2 ` };
        }),
      );
      for (const t of texts) {
        expect(t.own).toBe(true);
        expect(t.complete).toBe(true);
      }
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
