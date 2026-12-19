// In-process loopback server, v2.
//
// There is no daemon any more: the extension binds `127.0.0.1:0` in the host
// process when it loads, and the OS picks the port. These tests pin the
// properties that replaced the spawn/lock/state-file machinery:
//   - `bindServer(0)` reports the port the OS actually granted
//   - `getOrBindServer()` is a singleton within one module instance
//   - the bound listener serves /healthz, /health, /v1/models, /api/state
//   - closing a server frees it for a fresh bind
//   - two independent binds coexist on distinct ports
//   - `default(pi)` hands the host the listening URL
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunningServer } from "../extensions/mistral-vibe-quota.ts";

const mock = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/billing/budget") {
      return Response.json({ vibe_budget: { initial_budget: 300, usage_percentage: 1, reset_at: "2026-12-01T00:00:00Z" } });
    }
    if (url.pathname === "/v1/models") {
      return Response.json({ data: [{ id: "mistral-large-4-0", max_context_length: 1048576 }] });
    }
    if (url.pathname === "/v1/model-catalog") {
      return Response.json({ models: ["mistral-large-4-0"] });
    }
    return Response.json({}, { status: 404 });
  },
});

const dir = mkdtempSync(join(tmpdir(), "mv-inprocess-"));
process.env.MISTRAL_BASE = `http://127.0.0.1:${mock.port}`;
process.env.MISTRAL_VIBE_KEY = "mstrl_test";
// A scratch state dir only keeps the upstream-rejection log out of the user's
// home. The port and daemon variables are inert in v2; they are set anyway so
// the tests prove they no longer select a port or a mode.
process.env.MISTRAL_VIBE_STATE_DIR = dir;
process.env.MISTRAL_VIBE_PORT = "8871";
process.env.MISTRAL_VIBE_DAEMON = "1";
process.env.MISTRAL_VIBE_NO_DAEMON = "0";
process.env.VIBE_KEYS = join(dir, "keys.json");
process.env.PI_AGENT_DIR = join(dir, "agent");
writeFileSync(process.env.VIBE_KEYS, JSON.stringify({ keys: [] }));

// Dynamic import is required: the extension reads MISTRAL_* and binds its
// listener while the module body evaluates, so a static import would run before
// the environment above exists.
const plugin = await import("../extensions/mistral-vibe-quota.ts");
const { bindServer, getOrBindServer } = plugin;

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : undefined;

/** A JSON-object body; anything else is a shape failure, not a value to read. */
async function bodyOf(res: Response): Promise<Rec> {
  const parsed: unknown = await res.json();
  const body = rec(parsed);
  if (!body) throw new Error("expected a JSON object body");
  return body;
}

const get = (port: number, path: string): Promise<Response> => fetch(`http://127.0.0.1:${port}${path}`);

type ProviderConfig = {
  baseUrl: string;
  api: string;
  models: { id: string }[];
  oauth: unknown;
};

describe("in-process loopback server", () => {
  test("getOrBindServer() is a singleton with a real ephemeral port", async () => {
    const first = await getOrBindServer();
    const second = await getOrBindServer();
    expect(second).toBe(first);
    expect(first.port).toBeGreaterThan(0);
    // Port 0 was requested, so the URL carries the granted one, not `:0`.
    expect(first.url).toBe(`http://127.0.0.1:${first.port}/v1`);
  });

  test("/healthz reports the service, the build, and this listener's port", async () => {
    const server: RunningServer = await getOrBindServer();
    const res = await get(server.port, "/healthz");
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.ok).toBe(true);
    expect(body.service).toBe("mistral-vibe-omp");
    expect(body.version).toBe("2.0.0");
    expect(body.port).toBe(server.port);
    expect(body.pid).toBe(process.pid);
    expect(typeof body.startedAt).toBe("number");
    expect(typeof body.user_agent).toBe("string");
    // Cached catalog size, or null until the warm-up read finishes.
    expect(body.models === null || typeof body.models === "number").toBe(true);
  });

  test("/health and /api/state report mode in-process", async () => {
    const server: RunningServer = await getOrBindServer();
    // MISTRAL_VIBE_DAEMON=1 is exported above: v2 has no daemon, so the answer
    // must still be in-process.
    const health = await bodyOf(await get(server.port, "/health"));
    expect(health.mode).toBe("in-process");
    expect(health.port).toBe(server.port);
    const state = await bodyOf(await get(server.port, "/api/state"));
    expect(state.mode).toBe("in-process");
    expect(state.version).toBe("2.0.0");
  });

  test("/v1/models serves the catalog list", async () => {
    const server: RunningServer = await getOrBindServer();
    const res = await get(server.port, "/v1/models");
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.object).toBe("list");
    const rows = Array.isArray(body.data) ? body.data : [];
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.map((row) => rec(row)?.id)).toContain("mistral-large-4");
  });

  test("a closed server frees its port, and bindServer(0) binds again", async () => {
    const first = await bindServer(0);
    expect(first.port).toBeGreaterThan(0);
    await first.close();
    // Nothing listens on the closed port any more.
    await expect(get(first.port, "/healthz")).rejects.toThrow();

    const second = await bindServer(0);
    try {
      expect(second.port).toBeGreaterThan(0);
      expect((await get(second.port, "/healthz")).status).toBe(200);
    } finally {
      await second.close();
    }
  });

  test("two independent binds get distinct ports and both serve", async () => {
    const a = await bindServer(0);
    const b = await bindServer(0);
    try {
      expect(a.port).not.toBe(b.port);
      const [ha, hb] = await Promise.all([
        bodyOf(await get(a.port, "/healthz")),
        bodyOf(await get(b.port, "/healthz")),
      ]);
      // Each listener reports its own port, not a shared module global.
      expect(ha.port).toBe(a.port);
      expect(hb.port).toBe(b.port);
      expect(a.url).toBe(`http://127.0.0.1:${a.port}/v1`);
      expect(b.url).toBe(`http://127.0.0.1:${b.port}/v1`);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test("default(pi) registers the provider on the in-process listener", async () => {
    const server: RunningServer = await getOrBindServer();
    const commands: string[] = [];
    let cfg: ProviderConfig | undefined;
    await plugin.default({
      registerProvider: (_name: string, registration: ProviderConfig) => {
        cfg = registration;
      },
      registerCommand: (name: string) => {
        commands.push(name);
      },
    });
    if (!cfg) throw new Error("default(pi) did not register a provider");
    expect(cfg.baseUrl).toBe(server.url);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}/v1`);
    expect(cfg.api).toBe("openai-completions");
    expect(cfg.models.length).toBeGreaterThanOrEqual(5);
    expect(cfg.oauth).toBeTruthy();
    expect(commands).toEqual(["vibe-usage"]);

    // And that URL is the listener the host will call.
    const res = await fetch(`${cfg.baseUrl}/models`);
    expect(res.status).toBe(200);
  });
});
