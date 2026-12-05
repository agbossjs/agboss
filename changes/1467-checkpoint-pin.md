---
section: Breaking
issue: 1467
---

**One variable pins the registry's checkpoint** (#1467, #1466, ADR-0038, decision 111): `AGBOSS_SIGNERS_MINIMUM_SEQUENCE` and `AGBOSS_SIGNERS_HEAD` are gone; the checkpoint is `AGBOSS_SIGNERS_CHECKPOINT=<seq>:<recordHash>` (`agboss signers init` and `agboss signers pin` print it), so the sequence and the hash of its record can no longer be pinned apart. A value that is not that shape (empty, `5x:…`, a short or upper-case hash) pins nothing and fails closed. `agboss start` and the gate read the same variable. In the gate workflow template, step 1 runs `./node_modules/.bin/agboss` (never `npx`, which could go to the network) and step 2 installs with `npm ci --ignore-scripts`. Upgrade: replace the two repository variables with `AGBOSS_SIGNERS_CHECKPOINT`.
