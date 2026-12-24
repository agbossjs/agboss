---
section: Added
issue: 1626
---

**`agboss --remote <url>`: the operator commands against a running instance** (#1626, ADR-0047, part 4 of 4): `agboss health`,
`pauses`, `threads` and `executions list | get | audit | outbound | pending-outbound | feedback` call the instance's control plane
with a bearer token (`AGBOSS_REMOTE_TOKEN`, `--token-env`, a `0600` `--token-file` or `--token-stdin`: never an argument) instead of
booting the project's application — no project files, no database credentials. The URL must be `https` (plain `http` only to this
machine, or with `--allow-insecure-http`), no local application option is accepted with it, and the actor is the token's: `--actor`
is only what the user expects to be, and a mismatch is `control.actor-mismatch` before anything runs. A change
whose answer was lost, or that failed at a point where it may have run (a server error), is `remote.outcome-unknown`, with an exit code of its own (9) and the read-only command that shows the state; it is
never sent twice.
