---
section: Added
issue: 1619
---

**Secrets a cloud store holds, rotating under a running application** (#1619): `configureSecrets(appEnv, store, { apiKey: "prod/api-key" })` in
`defineConfig({ secrets })` or `@Application({ secrets })` binds keys of a `defineEnv` to AWS Secrets Manager, Google Secret Manager,
HashiCorp Vault (KV v1 and v2; a static token, the Kubernetes service account or an AWS IAM login) or your own `SecretSourceProvider` —
all in `@agboss/core/cloud`, with no SDK. They are fetched when the application starts, fail-closed
(`[environment.secret-fetch-failed]`, naming the key, the store and the status, never the answer), and `secret.reveal()` stays synchronous:
a refresh on the application's clock replaces the value, keeps the one in hand when the store is down, and a 401 from a model provider
refreshes the secret once. `app.close()` stops every timer. A key the storage or a PII policy seals under must be pinned with
`refreshInterval: Ttl.Forever` or a `version` (`[storage.rotating-encryption-secret]`). A variable a store holds is one secret for every
reader: one bound twice to different secrets, or also read from the process, refuses the start. A failed cloud login of a database is
`StoreError.DatabaseAuthFailed` (`store.database-auth-failed`).
