---
section: Fixed
issue: 1619
---

**`agboss describe` says which Vault and which engine a secret is in** (#1619): `apiKey → vault https://vault.internal:8200 (secret/agboss/llm#key) via token`
in place of `vault (token) agboss/llm#key`; `describe --json` has the address in `store` and the engine's `mount`. Of the address only its origin is
shown, so a login or a token written into the URL is not. No migration.
