// Bug-hunt regressions.
//
// Every case here was reproduced against the extension before it was fixed,
// using a throwaway upstream stub and a throwaway state dir under the OS temp
// directory (Termux: `$PREFIX/tmp`, never `/tmp`). Scenarios that need their
// own environment (state dir, upstream, port) run in `bughunt-child.ts`; the
// rest use the in-process server from `plugin.test.ts`'s harness shape.
//
// These are now ordinary tests: each one asserts the correct behavior, so a
// regression fails the suite instead of silently reintroducing the defect.
// Never delete one to make the suite green, and never mark one `test.failing`.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Rec = Record<string, unknown>;

const child = join(import.meta.dir, "bughunt-child.ts");

/** A state dir no developer daemon can satisfy, plus an env free of real keys. */
function scratchEnv(): { dir: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "mv-bughunt-"));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const k of ["MISTRAL_VIBE_KEY", "VIBE_KEYS", "PI_AGENT_DIR", "OMP_AGENT_DIR", "MISTRAL_VIBE_DAEMON"]) {
    delete env[k];
  }
  return {
    dir,
    env: {
      ...env,
      MISTRAL_VIBE_STATE_DIR: dir,
      MISTRAL_VIBE_NO_DAEMON: "1",
      MISTRAL_VIBE_PORT: String(8910 + Math.floor(Math.random() * 70)),
      PI_AGENT_DIR: join(dir, "agent"),
      VIBE_KEYS: join(dir, "keys.json"),
      MISTRAL_VIBE_KEY: "mstrl_bughunt",
    },
  };
}

/**
 * Run one scenario out of process. The extension reads its environment and binds
 * its port during module evaluation, so a scenario with its own state dir or
 * upstream must not share the parent's module instance.
 */
async function scenario(
  name: string,
  env: Record<string, string>,
): Promise<{ result: Rec; out: string; err: string; code: number }> {
  const proc = Bun.spawn([process.execPath, child], {
    env: { ...env, SCENARIO: name },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const line = out.trim().split("\n").filter(Boolean).pop() ?? "";
  let result: Rec = {};
  if (line.startsWith("{")) {
    const parsed: unknown = JSON.parse(line);
    const inner = typeof parsed === "object" && parsed !== null ? (parsed as Rec).result : undefined;
    if (typeof inner === "object" && inner !== null) result = inner as Rec;
  }
  return { result, out, err, code };
}

/** A listener that claims to be our service, standing in for a pre-upgrade daemon. */
function fakeDaemon(): { port: number; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      // 1.1.0 shape: service + port, no build id, and the old /api/state body.
      if (path === "/healthz") {
        return Response.json({ ok: true, service: "mistral-vibe-omp", port: server.port, pid: process.pid, startedAt: 1 });
      }
      if (path === "/health") return Response.json({ ok: true, service: "mistral-vibe-omp", mode: "daemon", port: server.port });
      if (path === "/api/state") return Response.json({ ok: true, mode: "old-daemon", served_by_old_code: true });
      return Response.json({ data: [] });
    },
  });
  return { port: server.port, stop: () => server.stop(true) };
}

describe("bug hunt: tool-call retry after visible text", () => {
  test("a retry after streamed text must not replay that text", async () => {
    // A retry is only invisible while nothing has been shown. Tool-call deltas
    // are held back, but a preamble written before the cut-off call is already
    // on the wire, so `retryable` must consult `payload` as well as `broken`;
    // without that the second attempt replayed "Let me write that file.".
    const { result } = await scenario("dup-text", scratchEnv().env);
    expect(result.preambleCount).toBe(1);
  });
});

describe("bug hunt: cooling keys disappear from /api/state", () => {
  test("a key cooling after a 401 stays visible in /api/state", async () => {
    // `keys.list` is built from `configuredKeys()`, so a key cooling after a
    // 401 is still reported (with `cooldown_s`) instead of vanishing exactly
    // when the user needs to see it. `/vibe-usage` counts the same list, which
    // is what keeps it from answering "no key: run /login" while
    // MISTRAL_VIBE_KEY is set.
    const { result } = await scenario("cooldown", scratchEnv().env);
    expect(Array.isArray(result.list) ? result.list.length : -1).toBe(1);
    expect(String(result.quotaText)).toContain("configured");
    expect(String(result.quotaText)).not.toContain("no key");
  });
});

describe("bug hunt: client abort on a non-stream turn", () => {
  test("aborting a non-stream request cancels the upstream fetch", async () => {
    // Both shapes share one disconnect controller: `upstreamChat` races it
    // against the request timeout, so a client that hangs up cancels the
    // upstream request instead of leaving it (and its billing) running.
    const { result } = await scenario("abort-nonstream", scratchEnv().env);
    expect(result.started).toBe(1);
    expect(result.cancelled).toBe(1);
  });
});

describe("bug hunt: loopback HTTP surface", () => {
  test("a request with a foreign Host header is refused", async () => {
    // A DNS-rebinding page resolves attacker.example to 127.0.0.1 and sends a
    // GET with no Origin, so the `Origin` check alone never runs. The `Host`
    // header must name a loopback host or the request is refused before any
    // route reads key fingerprints or spend.
    const { result } = await scenario("host-header", scratchEnv().env);
    expect(result.statusLine).not.toContain("200");
    expect(result.leakedKeys).toBeNull();
  });
});

describe("bug hunt: key precedence", () => {
  test("the request's Authorization key is preferred over keys.json", async () => {
    // The request's own key outranks the stored pool. Round-robin over the whole
    // pool let background reads (`/v1/models` on host startup, `/api/state`,
    // budget) advance the index, so a chat turn was billed to keys.json or
    // MISTRAL_VIBE_KEY while `/login` held a valid key.
    const { dir, env } = scratchEnv();
    writeFileSync(join(dir, "keys.json"), JSON.stringify({ keys: ["mstrl_disk_key"] }));
    const { result } = await scenario("key-precedence", env);
    expect(result.upstreamKeys).toEqual(["mstrl_login_key", "mstrl_login_key", "mstrl_login_key"]);
  });
});

describe("bug hunt: stream idle budget", () => {
  test("a non-numeric MV_STREAM_IDLE_MS falls back to the default", async () => {
    // `Number("300s")` is NaN and `setTimeout(fn, NaN)` fires on the next tick,
    // which aborted healthy streams as "idle". An unparseable budget now falls
    // back to the default instead of truncating the stream.
    const { result } = await scenario("idle-nan", { ...scratchEnv().env, MV_STREAM_IDLE_MS: "300s" });
    expect(result.text).toBe("hello");
    expect(result.error).toBeNull();
  });
});

describe("bug hunt: upgrade and reuse", () => {
  test("a daemon running older code is not adopted after an upgrade", async () => {
    // `/healthz` carries a build id and adoption requires it to match, so an
    // upgrade replaces the pre-upgrade daemon instead of being served by its old
    // effort tables and model ids. The stub answers as 1.1.0 (no build id).
    const fake = fakeDaemon();
    try {
      const { dir, env } = scratchEnv();
      writeFileSync(join(dir, "omp-server.json"), JSON.stringify({ service: "mistral-vibe-omp", port: fake.port, pid: 1, startedAt: 1 }));
      // Daemon mode stays on (no NO_DAEMON, no frozen DAEMON) so `default()`
      // takes the reuse path a normal host takes.
      const { result } = await scenario("reuse", {
        ...env,
        MISTRAL_VIBE_NO_DAEMON: "0",
        MISTRAL_VIBE_PORT: String(fake.port + 1),
      });
      expect(String(result.baseUrl)).not.toContain(String(fake.port));
    } finally {
      fake.stop();
    }
  });

  test("a host with MISTRAL_VIBE_DAEMON=1 still registers its provider", async () => {
    // The daemon branch is gated on being the process entry point, not merely
    // on DAEMON=1: a host that inherited it registers its provider instead of
    // hitting EADDRINUSE and calling `process.exit(0)` before that.
    const fake = fakeDaemon();
    try {
      const { env } = scratchEnv();
      const { out, code } = await scenario("reuse", {
        ...env,
        MISTRAL_VIBE_DAEMON: "1",
        MISTRAL_VIBE_NO_DAEMON: "0",
        MISTRAL_VIBE_PORT: String(fake.port),
      });
      expect(code).toBe(0);
      expect(out).toContain("baseUrl");
    } finally {
      fake.stop();
    }
  });
});
