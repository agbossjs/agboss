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
refreshes the secret once. `app.close()` stops every timer. A variable a store holds is one secret for every
reader: one bound twice to different secrets, or also read from the process, refuses the start. A failed cloud login of a database is
`StoreError.DatabaseAuthFailed` (`store.database-auth-failed`).

A key a storage or a PII policy seals under must be pinned by an immutable version (`[storage.rotating-encryption-secret]`) — an exact `versionId`
on AWS, a numeric version on Google and Vault KV v2, an explicit `version` of a store of your own; a stage, `latest` and `Ttl.Forever` alone are no pin, because a pod started after a rotation reads the new value — and no other key
of the application may sit in the same place of the same store, in any version (`[storage.secret-shared]`). A secret pinned to an immutable
version is asked once, whatever the refresh interval; so is every key a storage or a PII policy seals under. A rotated key or header reaches the next request of every model driver, with no restart. A test reads the process unless it passes
`cloudSecrets: true`; a profile takes a key back from the application's binding with `configureSecrets(appEnv, fromProcess, { key: "-" })`; the
stores have their own transport (`secretsFetch`), never the model providers'. A 401 (and a 403 of Bedrock that names a bad credential) refreshes every secret the request carried (the key, the
driver's secrets, its header secrets), naming the value it was refused and at most once a second; a key that cannot be renewed is the provider's failure.
