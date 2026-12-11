// Child harness for test/bughunt.test.ts — one scenario per child process.
//
// The extension captures MISTRAL_* at module load, so a scenario that needs a
// different upstream or a throwaway state dir cannot share the parent's module
// instance. The parent sets the environment and spawns this file; it prints one
// JSON line the parent asserts on.
import { connect } from "node:net";
import { join } from "node:path";

// The specifier is fixed, but the import must stay dynamic: the extension reads
// its environment and binds its port while the module body evaluates, so it has
// to load only after the parent's env is in place.
const PLUGIN = join(import.meta.dir, "..", "extensions", "mistral-vibe-quota.ts");
const scenario = process.env.SCENARIO ?? "";

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : undefined;

const chatCalls: string[] = [];
/** Authorization header each chat request carried, for the precedence case. */
const authSeen: string[] = [];
let chatCount = 0;
let cancelled = 0;

const enc = new TextEncoder();
const sse = (events: unknown[]): Response =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
        c.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );

const BUDGET = { vibe_budget: { initial_budget: 300, usage_percentage: 5, reset_at: "2026-12-01T00:00:00Z" } };

const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/billing/budget") return Response.json(BUDGET);
    if (url.pathname !== "/v1/chat/completions") return Response.json({ data: [] });
    chatCount++;
    const body = rec(await req.json().catch(() => ({}))) ?? {};
    chatCalls.push(typeof body.reasoning_effort === "string" ? body.reasoning_effort : "-");

    if (scenario === "key-precedence") {
      // Every authorized call reports which key the upstream saw.
      const auth = req.headers.get("authorization") ?? "";
      authSeen.push(auth.replace("Bearer ", ""));
      return Response.json({
        id: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }
    if (scenario === "idle-nan") {
      // One chunk, then the rest 30 ms later: any finite idle budget is fine.
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] })}\n\n`));
            setTimeout(() => {
              c.enqueue(enc.encode(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`));
              c.close();
            }, 30);
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    if (scenario === "cooldown") {
      // A rejected key: upstreamChat cools it for COOLDOWN_MS.
      return new Response('{"message":"Unauthorized"}', { status: 401 });
    }
    if (scenario === "dup-text") {
      // First attempt: visible text, then a tool call cut off mid-string.
      // Later attempts: a clean answer. The preamble is already on the wire.
      if (chatCount === 1) {
        return sse([
          { id: "m", choices: [{ index: 0, delta: { content: "Let me write that file. " }, finish_reason: null }] },
          { id: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"a.js","content":"const x = ' } }] }, finish_reason: null }] },
          { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        ]);
      }
      return sse([
        { id: "m", choices: [{ index: 0, delta: { content: "Let me write that file. DONE" }, finish_reason: null }] },
        { id: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 3 } },
      ]);
    }
    if (scenario === "abort-nonstream") {
      // Slow body; `cancel` is the only way to learn the client went away.
      return new Response(
        new ReadableStream({
          async start(c) {
            await Bun.sleep(1500);
            try {
              c.enqueue(enc.encode(JSON.stringify({ id: "m", choices: [{ index: 0, message: { role: "assistant", content: "late" }, finish_reason: "stop" }] })));
              c.close();
            } catch {
              // already cancelled
            }
          },
          cancel() {
            cancelled++;
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }
    return Response.json({
      id: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  },
});

process.env.MISTRAL_BASE = `http://127.0.0.1:${upstream.port}`;

const mod = (await import(PLUGIN)) as { default: (pi: unknown) => Promise<void> };
let base = "";
let quota: ((args: string, ctx: unknown) => unknown) | null = null;
await mod.default({
  registerProvider(_n: string, cfg: { baseUrl: string }) {
    base = cfg.baseUrl.replace(/\/v1$/, "");
  },
  registerCommand(_n: string, command: { handler: (args: string, ctx: unknown) => unknown }) {
    quota = command.handler;
  },
});

const post = (body: unknown, signal?: AbortSignal): Promise<Response> =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });

const rawGet = (port: number, request: string): Promise<string> => {
  const { promise, resolve } = Promise.withResolvers<string>();
  const sock = connect(port, "127.0.0.1", () => sock.write(request));
  let out = "";
  sock.on("data", (d: Buffer) => (out += d.toString()));
  sock.on("end", () => resolve(out));
  sock.on("close", () => resolve(out));
  setTimeout(() => {
    sock.destroy();
    resolve(out);
  }, 4000);
  return promise;
};

let result: unknown;

if (scenario === "cooldown") {
  const rejected = await post({ model: "mistral-large-4", messages: [] });
  const state = rec(await (await fetch(`${base}/api/state`)).json()) ?? {};
  const keys = rec(state.keys) ?? {};
  // With no UI attached, /vibe-usage prints through console.log.
  let printed = "";
  const log = console.log;
  console.log = (...args: unknown[]) => {
    printed += args.join(" ") + "\n";
  };
  try {
    await quota?.("", {});
  } finally {
    console.log = log;
  }
  result = {
    chatStatus: rejected.status,
    list: Array.isArray(keys.list) ? keys.list : null,
    quotaText: printed.trim(),
  };
} else if (scenario === "dup-text") {
  const raw = await (await post({ model: "zai-glm-5-3-flash", messages: [], stream: true, reasoning_effort: "high" })).text();
  const events = raw
    .split("\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => rec(JSON.parse(l.slice(6))) ?? {});
  const first = (e: Rec): Rec => {
    const choices = e.choices;
    return Array.isArray(choices) ? (rec(choices[0]) ?? {}) : {};
  };
  const text = events
    .map((e) => {
      const delta = rec(first(e).delta) ?? {};
      return typeof delta.content === "string" ? delta.content : "";
    })
    .join("");
  result = {
    preambleCount: (text.match(/Let me write that file\./g) ?? []).length,
    text,
    finishes: events.map((e) => first(e).finish_reason).filter(Boolean),
    upstreamEfforts: chatCalls,
  };
} else if (scenario === "abort-nonstream") {
  const ac = new AbortController();
  const pending = post({ model: "mistral-large-4", messages: [] }, ac.signal)
    .then(() => "resolved")
    .catch((e: Error) => `client:${e.name}`);
  await Bun.sleep(200);
  ac.abort();
  await pending;
  await Bun.sleep(2000);
  result = { cancelled, started: chatCount };
} else if (scenario === "host-header") {
  // A page on attacker.example that re-resolved to 127.0.0.1 sends exactly this
  // request: no Origin (a GET needs none), a foreign Host.
  const port = Number(new URL(base).port);
  const raw = await rawGet(port, "GET /api/state HTTP/1.1\r\nHost: evil.attacker.example\r\nConnection: close\r\n\r\n");
  const idx = raw.indexOf("\r\n\r\n");
  let body: Rec | null = null;
  try {
    body = rec(JSON.parse(raw.slice(idx + 4)));
  } catch {
    body = null;
  }
  const keys = rec(body?.keys) ?? {};
  result = {
    statusLine: raw.split("\r\n")[0] ?? "",
    leakedKeys: Array.isArray(keys.list) ? keys.list : null,
    leakedBudget: body?.budget !== undefined && body?.budget !== null,
  };
} else if (scenario === "key-precedence") {
  // The host lists models at startup, so the round-robin index is already
  // advanced before the first chat turn, exactly as in a real session.
  await fetch(`${base}/v1/models`);
  const send = (token: string) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: "mistral-large-4", messages: [] }),
    }).then((r) => r.status);
  // Three turns cover the whole pool (request key, env key, disk key) no matter
  // where the round-robin index starts, so the observation is not timing-bound.
  const statuses = [
    await send("mstrl_login_key"),
    await send("mstrl_login_key"),
    await send("mstrl_login_key"),
  ];
  result = { statuses, upstreamKeys: authSeen };
} else if (scenario === "idle-nan") {
  const raw = await (await post({ model: "m", messages: [], stream: true })).text();
  const events = raw
    .split("\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => rec(JSON.parse(l.slice(6))) ?? {});
  const first = (e: Rec): Rec => {
    const choices = e.choices;
    return Array.isArray(choices) ? (rec(choices[0]) ?? {}) : {};
  };
  result = {
    text: events
      .map((e) => {
        const delta = rec(first(e).delta) ?? {};
        return typeof delta.content === "string" ? delta.content : "";
      })
      .join(""),
    error: (rec(events.find((e) => e.error)?.error) ?? {}).message ?? null,
  };
} else if (scenario === "reuse") {
  // The baseUrl the host settled on tells the parent whether it adopted the
  // listener already recorded in the state file.
  result = { baseUrl: base };
} else {
  result = { unknown: scenario };
}

console.log(JSON.stringify({ result }));
upstream.stop(true);
process.exit(0);
