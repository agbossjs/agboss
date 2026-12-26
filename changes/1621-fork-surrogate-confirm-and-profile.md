---
section: Changed
issue: 1621
---

**`app.fork` and `agboss executions fork` surrogate confirmation, `--surrogate-pii`, and `ForkOverrides.profile`** (#1621):

- Renamed `ForkError.MaskedSource` (`fork.masked-source`) to `ForkError.SurrogateLiveRefused` (`fork.surrogate-live-refused`), which can now be explicitly confirmed for a live fork with `allowSurrogateLiveEffects: true` / `--confirm-surrogate-live`.
- Added `--surrogate-pii` to `agboss executions fork` to explicitly request `#885` deterministic surrogates on live checkpoints.
- Added `overrides.profile` (`string | readonly string[]`) on `ForkOverrides` for ephemeral dry-run profile overlays (refused on live forks with `fork.unkept-override`).

No migration.
