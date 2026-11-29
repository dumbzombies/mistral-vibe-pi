# Changelog

All notable changes to this project are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions
follow [Semantics](https://semver.org/) loosely (major.minor).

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
