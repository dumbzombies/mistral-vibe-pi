# Memory bank

Persistent project memory so a new session resumes without re-reading the repo.

## Files

- `state.md` — always-current status. Rewrite with: Goal, Today's progress, Blockers, Next actions.
  Update it last, after code and docs land.
- `memory.md` — persistent knowledge. Append `## <date> — <topic>` entries; keep decisions and
  gotchas; never silently delete history. Supersede a wrong entry by appending a newer one.
- `AGENTS.md` (this folder) — memory-bank house rules.
- Root `AGENTS.md` — stable repo guidance for every tool. Re-read at session start.

## Workflow

1. Session start: read `.agents/state.md`, then `.agents/memory.md`.
2. During work: verify with `bun test`; smoke-run the changed surface.
3. After a large successful task (feature, multi-file change, root-cause fix, contract change):
   run the **sync** skill — append to `memory.md`, rewrite `state.md`.

No secrets, tokens, or private URLs in memory files. Key fingerprints only, never raw keys.
