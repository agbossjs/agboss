---
section: Added
issue: 1031
---

**`agboss eval migrate-cases --holdout-only` for custodian holdout migrations** (#1031, #1468):
reads the verified hidden dataset pinned by `holdoutReference` from the external holdout store
(`--holdout-store` / `AGBOSS_HOLDOUT_STORE`), runs `--transform` / `--rename` with sealed trust
files, reports moved or dropped cases strictly by opaque `h-…` id and any throw by error class name
alone, and writes the unsigned migrated dataset (mode `0600`) to `--out <file>` for publication and
signing via `agboss holdout rotate --replace`.
