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
   secret lives: `configureSecrets(appEnv, store, { key: "secret-id" | { secretId, jsonKey?, version?, versionId? } }, { refreshInterval?, timeout? })`
   in `defineConfig({ secrets })` or `@Application({ secrets })`. A later profile wins per key over the application's.
   A binding of a profile is read under that profile only, so a `dev` that has none reads the process; a binding of `@Application`
   is read under every profile, `dev` included, unless the profile takes the key back (`fromProcess`). `testWith` ignores both.
2. **`Secret.reveal()` stays synchronous.** A bound secret is a live cell: the start fetches every bound secret (fail-closed,
   `[environment.secret-fetch-failed]`, never the answer), and a background refresh on the application's `Clock` replaces the
   value. One fetch serves every JSON key of one `(store, secret id, version)`.
3. **A refresh is fail-open until the value is refused.** A store that is down keeps the value in hand, warns and is asked again
   after a backoff (1 s doubling to 30 s), which no refusal shortens. A refusal from the provider — a 401, Bedrock's 403 of a bad credential, Google's 400 of an API key or
   an `invalid_grant` — or `secretInvalidate` refreshes once, however many callers say it at once. It condemns only the credential
   the refused request carried: while that cannot be renewed it is no longer served. The request's other secrets are fetched again and served on.
4. **The stores speak HTTP and sign with `AwsAuth` / `GcpAuth`; no SDK.** Descriptors are frozen and load nothing; settings are
   resolved once at start. `agboss check` lists the variables the process must hold: a store's settings and login, and not the
   variables a store holds. Each driver bounds its requests; a store of one's own is bounded by the framework (`timeout`, ten seconds
   by default), at the start, at a refresh and at the close. An AWS region is checked to be a region's name before it is part of a host name.
5. **Keys sealed under stored data do not rotate live.** A `@DatabaseStorage` key (`piiSecret`, `idempotencySecret`, their
   previous ones, `anonymisationSecret`) and a PII policy's key must be pinned by an **immutable version**
   (`[storage.rotating-encryption-secret]`): an exact `versionId` (AWS), a numeric version (Google, Vault KV v2), an explicit
   version of a custom store (never `latest`). A stage, `latest` and
   `Ttl.Forever` alone are no pin: `Ttl.Forever` stops the polling of one instance, and every pod started after a rotation reads the new
   value. The framework reads these keys by variable name, so a bound variable carries the value it had at the start there. One
   variable is one secret for every reader, and no other component's key is the same secret (`[storage.secret-shared]`). That is
   judged twice, and neither check is complete. By the place, in any version, before anything is fetched. Compared: an AWS name or ARN
   in a region, whichever of AWS's endpoints is asked, and the account when both tell it; a Google project as written, id and
   endpoint; a Vault address and the one path its namespace, mount and id make; the `kind`, `describes` and id of a store of one's own;
   a JSON key, one left out overlapping every field. Not compared, since only a request could tell: a Google project's number and its id,
   Google's regional and mTLS endpoints, a host name of one's own that leads to a store, a copy or a replica, an ARN without its
   ending whose name ends like one. By the value, once the stores have answered and before anything is built: a sealing key equal to, inside or a
   field of another bound secret, and a bound one against the process's secrets — for the versions that start read, not at a refresh. So a secret
   the place misses is found only when both bindings read one version. A refusal names the bindings only. A key that seals stored data is asked for
   once, whatever the interval, and keeps the value of the start.
   A sealing key in use that ends with white space cannot be held by a store: it is rotated from its variable through `previous…Secret`.
6. **A database login is a source, not a password.** `RdsIamAuth`, `RedisIamAuth`, `CloudSqlIamAuth` and `MongoIamAuth` give a
   source whose credential every new connection reads (a token; the keys of the role for MongoDB's `aws-iam` mechanism): renewed five minutes before it ends (a connect in its last ten seconds waits for the renewal), one exchange for all callers,
   a refused token dropped from the cache (a mint in the same second may sign the same bytes), a failed exchange backed off and told as `StoreError.DatabaseAuthFailed`. Open pools are never
   torn down; a pool recycles connections by a lifetime derived from the token's, so new connections use new tokens and a
   transaction in flight finishes on the credential it began with.

## Consequences

- A rotated key or header of a model driver, an MCP server or an A2A agent, and the keys of S3, need no restart. What is read once does: the environment of a
  stdio MCP server, a database password. The mesh's keys are rotated by an overlap of the old and the new one at every peer, never live at one side.
- A `401` of an MCP server's or an A2A agent's authentication is followed by one more request, with the same message id and idempotency key, once the store
  has given another value: a request that only reads, or a call to an AGBoss application, which deduplicates it. A `401` does not prove that nothing ran, and the call may move money, so a foreign server gets it once. A store outage during a refresh costs a warning, not an outage.
- A secret that seals data is rotated by a rollout (`previous…Secret`), as before.
- A database password read from a plain variable is the value of the start: only a `DatabaseAuthProvider` rotates live.
- A command that opens the stores without the application (`agboss db`, `doctor`, `rag index`, `executions`, eval cases from past
  executions) fetches the same secrets, or fails: it never falls back to a variable of the shell. `agboss db` fetches the database's only.
- The version a sealing key is pinned to must outlive the data: the store may delete an old one (see [Environments](Environments)).
- The satellite stores (`@agboss/postgres`, `mysql`, `redis`, `mongodb`) take the sources in #1628.
