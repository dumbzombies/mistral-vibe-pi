# mistral-vibe-pi

[![CI](https://github.com/dumbzombies/mistral-vibe-pi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/dumbzombies/mistral-vibe-pi/actions/workflows/ci.yml) [![Docs](https://img.shields.io/badge/docs-dumbzombies.github.io%2Fpi-blue)](https://dumbzombies.github.io/mistral-vibe-pi/) [![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Mistral Vibe as an [omp](https://github.com/dumbzombies/omp) plugin and a [pi](https://pi.dev) package.

Mistral bills tool use against an API key's $30/month budget. The Vibe client draws on a
separate $300/month allowance and marks its traffic with a Vibe `User-Agent` plus
`metadata.call_source: "vibe_code"`. This package puts the plain OpenAI-compatible surface
on that endpoint with those markers, so agent traffic comes out of the Vibe allowance.

Works with `omp`, `pi`, and `pi-bolt`.

## Install

```bash
omp plugin install github:dumbzombies/mistral-vibe-pi
```

```bash
pi install git:github.com/dumbzombies/mistral-vibe-pi
```

Install both if you use both agents; each process serves itself.

## First run

Restart the agent, then:

```
/login        pick Mistral Vibe, paste your mstrl_ key
/model        pick a mistral-vibe/* model
/vibe-usage   used %, dollars left, reset date, configured keys
```

`/login` checks the key against the billing endpoint before saving it, so a wrong paste
fails immediately instead of on the first chat.

Check the install:

```bash
omp plugin list    # mistral-vibe-pi@2.0.0
pi list            # git:github.com/dumbzombies/mistral-vibe-pi
```

Remove it with `omp plugin uninstall mistral-vibe-pi` or
`pi remove git:github.com/dumbzombies/mistral-vibe-pi`.

## Models

| id | context | notes |
|---|---|---|
| `mistral-large-4` | 1M | reasoning, vision |
| `mistral-medium` | 256k | reasoning, vision |
| `glm-5.3` | 1M | reasoning |
| `glm-5.3-flash` | 1M | reasoning, vision |
| `deepseek-v4.1-flash` | 1M | reasoning, vision |

Thinking levels are clamped per model (GLM and DeepSeek get their own maps, Mistral Medium
rejects `low`, Mistral Large supports `high`), so no `--thinking` value gets a 422.

`GET /v1/models` is the capability-negotiation channel, not a stub: every row carries
`name`, `description`, `context_length`, `max_completion_tokens`,
`architecture.input_modalities`, `capabilities.{tools,vision,reasoning,parallel_tool_calls}`,
`supported_parameters` and a truthfully-stamped `pricing`. `GET /v1/models/{id}` answers
for one model and 404s with `model_not_found` otherwise. Wire ids (`mistral-large-4-0`)
and display names (`Mistral Large 4 (Vibe)`) are routable on the chat endpoints but not
listed, so pickers show one row per model.

`pricing` is `null` on every row with `pricing_known: false` and
`pricing_source: "unknown"`: the Vibe plan bills a subscription allowance, so there is no
per-token rate to publish and no honest way to stamp a price. A `"0"` there would be read
as "free" by every price-sorting picker.

`max_tokens` (or `max_completion_tokens`) is clamped to the model's ceiling before the
request leaves the process: a flat 32000 from an agent is served, 999999 becomes 262144 on
Mistral Large, and a request for 100 stays 100.

## How it runs

Fully in-process. When the extension loads it binds an `http.Server` on
`127.0.0.1:0` and the OS hands it an ephemeral port; that server is the provider's
`baseUrl`. There is no child process to spawn, no fixed port to contend for, no lock or
state file, and no handshake to wait on, so a second agent cannot collide with the first:
each process serves itself and exits with it. `GET /healthz` reports liveness,
`service`, `version`, the bound `port` and the model ids.

The HTTP surface answers only to loopback hostnames (`127.0.0.1`, `localhost`, `[::1]`).
A request whose `Host` names anything else is refused before any route runs, so a
DNS-rebinding page that resolves its own name to 127.0.0.1 cannot read key fingerprints or
spend, or POST to burn quota.

Upstream rejections are appended to `~/.mistral-vibe/omp-errors.log` with the status, model,
effort, and error body, rolling to `.1` at 256 KiB.

## Configuration

| variable | default | meaning |
|---|---|---|
| `MISTRAL_VIBE_KEY` | unset | key to use instead of `/login` |
| `MISTRAL_VIBE_STATE_DIR` | `~/.mistral-vibe` | error log directory |
| `MISTRAL_VIBE_VERSION` | `3.1.5` | version in the Vibe `User-Agent` |
| `MISTRAL_VIBE_NO_DAEMON` | unset | accepted and ignored; there is no daemon |
| `MISTRAL_BASE` | `https://api.mistral.ai` | upstream override |

Keys are read from, in order: the request's `Authorization` header, `MISTRAL_VIBE_KEY`,
`~/.mistral-vibe/keys.json` (`{"keys": ["mstrl_…"]}`, rotated round-robin with cooldown on
401/429), the agent's `auth.json`, and omp's `agent.db` after a `/login` there.

## Troubleshooting

`/vibe-usage` says no key: run `/login`, or export `MISTRAL_VIBE_KEY`.
Provider missing from `/model`: the extension failed to load; run `omp plugin doctor` or
start `pi` once from a terminal to see the error.
Chat works but quota fails: the key came from the request header only; re-run `/login`.
The model list is empty in `pi`: run `/login` once; `pi` only shows models from providers
you have credentials for.
The bound port changes every session: expected, the OS picks a free one and the provider
`baseUrl` carries it. Curl the port printed by `/healthz`, not a saved one.

## Tests

```bash
bun test
```

Provider registration, in-process bind on an ephemeral port, streaming, tool calls,
truncation retry, effort clamping, key rotation, quota parsing, the `/v1/models`
capability schema, `max_tokens` clamping, and the fixed regressions in
`test/bughunt.test.ts`.

## License

MIT
