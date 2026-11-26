# mistral-vibe-pi

Mistral Vibe as an [omp](https://github.com/dumbzombies/omp) plugin and a [pi](https://pi.dev) package.

It adds a `mistral-vibe` provider, a `/login` entry for your Vibe key, and `/vibe-usage`.
Requests leave with the Vibe client `User-Agent` and `metadata.call_source: "vibe_code"`,
so they bill against the $300/month Vibe allowance, not the $30 API budget.

## Install

omp:

```bash
omp plugin install github:dumbzombies/mistral-vibe-pi
```

pi:

```bash
pi install git:github.com/dumbzombies/mistral-vibe-pi
```

Restart the agent, then:

```
/login      → Mistral Vibe → paste your mstrl_ key
/model      → pick a mistral-vibe/* model
/vibe-usage → used %, dollars left, reset date, configured keys
```

Both agents show the package afterwards: `omp plugin list`, `pi list`.

Remove it with `omp plugin uninstall mistral-vibe-pi` or `pi remove git:github.com/dumbzombies/mistral-vibe-pi`.

## Models

| id | context | notes |
|---|---|---|
| `mistral-large-4-0` | 1M | reasoning, vision |
| `mistral-medium-latest` | 256k | reasoning, vision |
| `zai-glm-5-3` | 1M | reasoning |
| `zai-glm-5-3-flash` | 1M | reasoning, vision |
| `deepseek-v4-1-flash-1017` | 1M | reasoning, vision |

`reasoning_effort` is clamped to what each model accepts, so any `--thinking` level is safe.

## Runtime

The extension runs one daemon per user and both agents share it. The daemon picks the
first free port from 8790 and publishes `{service, port, pid}` to
`~/.mistral-vibe/omp-server.json`; agents read that file, never probe. `GET /healthz`
reports liveness only. Upstream failures land in `~/.mistral-vibe/omp-errors.log`.

Needs `bun` or `node >= 22` on `PATH` (that is what runs the daemon).

## Configuration

| variable | default | meaning |
|---|---|---|
| `MISTRAL_VIBE_KEY` | — | key to use instead of `/login` |
| `MISTRAL_VIBE_PORT` | `8790` | first port to try |
| `MISTRAL_VIBE_STATE_DIR` | `~/.mistral-vibe` | server file, error log |
| `MISTRAL_VIBE_RUNTIME` | `bun`, then `node` | runtime that runs the daemon |
| `MISTRAL_VIBE_VERSION` | `3.1.4` | version in the Vibe `User-Agent` |
| `MISTRAL_VIBE_NO_DAEMON` | — | `1` keeps the server in the agent process |
| `MISTRAL_BASE` | `https://api.mistral.ai` | upstream override |

Keys are also read from `~/.mistral-vibe/keys.json` (`{"keys": ["mstrl_…"]}`), from the
agent's `auth.json`, and from omp's `agent.db` when `/login` stored it there.

## Tests

```bash
bun test
```

75 tests covering the provider, streaming, tool calls, effort clamping, key rotation,
quota parsing, and daemon lifecycle.

## License

MIT
