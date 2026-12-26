---
section: Added
issue: 1401
---

**Published `sealedCheckpointSaverContract` and internal sealing exports** (#1401): `@agboss/core/testing/contracts` now exports `sealedCheckpointSaverContract` to run `checkpointSaverContract` under `SealingCheckpointSaver` and verify against the raw saver that no canary leaks, envelopes survive `getTuple`/`list`/`putWrites`, key rotation and re-seal work, and unsealed/malformed/relocated values fail closed; `SealingCheckpointSaver` and `SealKeys` are exported from `@agboss/core/internal` (never the public root API).
