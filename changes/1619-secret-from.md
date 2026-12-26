---
section: Added
issue: 1619
---

**`secret.from(source, target, options?)` shorthand and `describe --json` `secrets` field** (#1619): single-profile applications can bind a cloud secret directly inside `defineEnv` or component options with `secret.from(provider, target, { refreshInterval?, timeout? })`, sharing the same fail-closed startup prefetch, live rotation, masking, `[storage.rotating-encryption-secret]`, and `[storage.secret-shared]` checks as `configureSecrets`. A profile's `configureSecrets` binding on the same reference overrides it; unbinding with `fromProcess` fails closed because there is no process variable to fall back to. `describeApplicationData` (`agboss describe --json`) now includes `application.secrets` (`key`, `store`, `secretId`, optional `jsonKey`/`version`/`versionId`, and `renewal`), omitted when no cloud secrets are bound and never exposing values.
