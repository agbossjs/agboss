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
version is asked once, whatever the refresh interval; so is every key a storage or a PII policy seals under. A rotated key or header reaches the next request of every model driver, MCP server and A2A agent, with no restart. A test reads the process unless it passes
`cloudSecrets: true`; a profile takes a key back from the application's binding with `configureSecrets(appEnv, fromProcess, { key: "-" })`; the
stores have their own transport (`secretsFetch`), never the model providers'. A 401 (and a 403 of Bedrock that names a bad
credential, Google's 400 of an API key or an `invalid_grant`) refreshes the secret the refused request carried, naming the value and at most once
a second, or when its backoff ends while the store fails; the other secrets of the request are only fetched again, never withheld. A key that cannot be renewed is the provider's failure, and
an error answer that echoes a secret — in its body, its status text or a header, as it is, trimmed, JSON-escaped or percent-encoded — comes back
without it, as does an error a transport throws and an error told inside an accepted answer; a value of fewer than eight characters is not looked for. One trailing line break of a store's value (a secret saved from a file) is dropped, so the value sent, compared and scrubbed is one; a key
stored data is sealed under loses nothing: outer white space refuses the start. A key already in use that ends with a line break stays in its variable, or is rotated from
there through `previousPiiSecret`; stored without the line break it would be another key.

The spellings of one secret a text tells are found: an ARN and its name, AWS's endpoints of a region, Vault's namespace, mount and id as one path, a last dot,
a slash more, a JSON key left out; the wiki lists what is not (Environments, "What is compared"). Once the
stores have answered and before anything is built, a sealing key equal to, or inside, the value of another bound secret (or, when a store holds it, of a
secret of the process) refuses the start, naming the bindings only. One fetch of a store of your own is bounded by `configureSecrets(…, { timeout })`, ten seconds by default (a driver bounds
its own requests). `agboss db`, `doctor`, `rag index` and `executions` open the database the bindings and the profile's `configureEnv` name, or fail:
never the one a stale variable of the shell names. `agboss db` fetches the database's secrets only, so a migration's role needs no other. An AWS region that is no region's name is refused before it is part of a host name.

The headers of `@McpServer` and `@A2AAgent` are read from the secret at every request. A 401 of the server's authentication fetches the secret again and
sends the same request once more — the same `messageId` and `_meta.callId`, one call in the record, one charge — when the store has another value and the
request only reads or goes to a server you declare an AGBoss application (`target: { application }`), which deduplicates it: a `401` does not prove that a
foreign server did nothing. Its call goes out once and fails as one that may have run, so let the store keep the old value valid for one `refreshInterval`.
What an A2A agent's card says of itself no longer earns a second send, after a `401` or any other unknown outcome: declare `target.application`. Never
after another status, a timeout, a dropped connection, an answer that began or a 401 that answers the message itself. The keys of `S3Driver` held in secrets
are read at every request too, and renewed once when the service says that they expired; any other 401 renews them for the next request only. A stdio MCP server keeps the
environment it was started with, an open stream the credential it was opened with. The mesh's keys rotate by an overlap of the old and the new one.
