# ADR-0049: Profile-bound rotating secrets and IAM database credentials

Status: accepted (#1619; epic #1609). Builds on #1324 (`defineEnv`, `Secret`) and #1618 (`AwsAuth`, `GcpAuth`, no-SDK signing).

## Context

`defineEnv` read process variables once, and a store opened its pool on a static URL password. A production workload on AWS,
Google Cloud or Kubernetes keeps its secrets in a store that rotates them on a schedule (AWS Secrets Manager, Google Secret
Manager, HashiCorp Vault) and logs in to its databases with a short-lived token (RDS and Aurora IAM, Cloud SQL IAM, ElastiCache
and Memorystore, MongoDB `MONGODB-AWS` / `MONGODB-OIDC`). Restarting every pod at each rotation is an outage a rotation should
never be.

## Decision

1. **`defineEnv` stays vendor-neutral.** `secret("DATABASE_URL")` names a variable, never a store. A profile says where the
   secret lives: `configureSecrets(appEnv, store, { key: "secret-id" | { secretId, jsonKey?, version?, versionId? } }, { refreshInterval? })`
   in `defineConfig({ secrets })` or `@Application({ secrets })`. A later profile wins per key over the application's.
   Local `dev` and `testWith` read the process and touch no cloud.
2. **`Secret.reveal()` stays synchronous.** A bound secret is a live cell: the start fetches every bound secret (fail-closed,
   `[environment.secret-fetch-failed]`, never the answer), and a background refresh on the application's `Clock` replaces the
   value. One fetch serves every JSON key of one `(store, secret id, version)`.
3. **A refresh is fail-open until the value is refused.** A store that is down keeps the value in hand, warns and is asked again
   after a backoff (1 s doubling to 30 s). A 401 from the provider (or `secretInvalidate`) refreshes once, however many callers
   say it at once; while that refresh fails the refused value is no longer served.
4. **The stores speak HTTP and sign with `AwsAuth` / `GcpAuth`; no SDK.** Descriptors are frozen and load nothing; settings are
   resolved once at start, so `agboss check` finds every variable.
5. **Keys sealed under stored data do not rotate live.** A `@DatabaseStorage` key (`piiSecret`, `idempotencySecret`, their
   previous ones, `anonymisationSecret`) and a PII policy's key must be pinned by an **immutable version**
   (`[storage.rotating-encryption-secret]`): an exact `versionId` (AWS), a numeric version (Google, Vault KV v2), an explicit
   version of a custom store (never `latest`). A stage, `latest` and
   `Ttl.Forever` alone are no pin: `Ttl.Forever` stops the polling of one instance, and every pod started after a rotation reads the new
   value. The framework reads these keys by variable name, so a bound variable carries the value it had at the start there. One
   variable is one secret for every reader, and no other component's key sits in the same place of the same store — store, secret
   id and JSON key, whatever the version (`[storage.secret-shared]`). A pinned secret needs no refresh timer.
6. **A database login is a source, not a password.** `RdsIamAuth`, `RedisIamAuth`, `CloudSqlIamAuth` and `MongoIamAuth` give a
   source whose credential every new connection reads (a token; the keys of the role for MongoDB's `aws-iam` mechanism): renewed five minutes before it ends, one exchange for all callers,
   a refused token dropped from the cache (a mint in the same second may sign the same bytes), a failed exchange backed off and told as `StoreError.DatabaseAuthFailed`. Open pools are never
   torn down; a pool recycles connections by a lifetime derived from the token's, so new connections use new tokens and a
   transaction in flight finishes on the credential it began with.

## Consequences

- A rotation needs no restart. A store outage during a refresh costs a warning, not an outage.
- A secret that seals data is rotated by a rollout (`previous…Secret`), as before.
- A database password read from a plain variable is the value of the start: only a `DatabaseAuthProvider` rotates live.
- The satellite stores (`@agboss/postgres`, `mysql`, `redis`, `mongodb`) take the sources in #1628.
