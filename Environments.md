# Environments

The application's own settings (#261, #1324): one `defineEnv` per application, in a `*.env.ts` file next to
the application file (`agboss create` writes `src/config/app.env.ts`); workflows have none. It names the process variables the application reads,
once, as `env(...)` and `secret(...)` references, and the framework resolves them when the application
starts. The same code and the same `providers` run in every profile — only values differ (dev / prod
parity, 12-factor).

```
src/
  audit.application.ts          @Application({ ... })
  audit.env.ts                  export const auditEnv = defineEnv({ ... })
  config/
    dev.config.ts               export default defineConfig({ env: configureEnv(auditEnv, { ... }) })
    test.config.ts              what tests run on
    prod.config.ts              profile "prod"
```

## The variables

`defineEnv` takes one reference per key. A reference is a value that is not read yet — it is the
variable's name, how to parse it and its default:

```ts file=src/audit.env.ts
// audit.env.ts — the process variables the application reads: references, never values
import { defineEnv, env, secret } from "@agboss/core";

export const auditEnv = defineEnv({
  auditUrl: env("AUDIT_URL"), // a string from a process variable, read when the app starts
  databaseUrl: secret("DATABASE_URL"), // a Secret: no default
  port: env.integer("PORT", { default: 8080 }),
  debug: env.boolean("DEBUG", { default: false }), // true / false / 1 / 0
});
```

- `env("X")` is `env.text("X")`; the other readers are `env.integer`, `env.number`, `env.boolean`,
  `env.duration` (`30d`, `24h`, `15m`, `10s`), `env.ttl` (a duration or `forever`), `env.bytes`
  (`64kb`, `10mb`) and `env.usd`, each with `{ default }`. There is no `env.flag`: it is `env.boolean`.
- **Optional variables (#266 S90):** `env.optional("X")`, `env.integer.optional("X")` and
  `env.boolean.optional("X")` are typed `string | undefined`, `number | undefined`,
  `boolean | undefined`. An unset (or empty) variable is `undefined` — not a missing variable, the
  start goes on — and a set one is still checked (`PORT=soon` fails). `secret.optional("X")` is
  `Secret | undefined`. Use it where the reader has its own default, such as a provider's base URL,
  so the default is not repeated.
- The dictionary is frozen and method-free; a key `then`, `__proto__`, `constructor` or `prototype`
  does not compile. `auditEnv.databaseUrl` is itself the `SecretRef` a component option takes
  (`bearer(ref)` makes an `Authorization: Bearer` source from a secret).
- **The framework's own storage and providers read no key of it**: a driver's path, URL and keys are
  references of their own (`SqliteDriver({ path: env("SQLITE_PATH") })`,
  `secret("OPENROUTER_API_KEY")`) read from the process when the application starts, so there is
  nothing to declare for them (#1313, #1321).

## Reading it

A component takes the resolved values with `deps: [auditEnv]`: the dictionary is a dependency token,
and the value injected is `InferEnv<typeof auditEnv>` — every key with the type its reference
stands for, a secret a `Secret`. Components read it through the constructor, never `process.env`
(the `agboss/no-process-env` lint rule):

<!-- snippet-context
import { Application, Budget, BudgetScope, Ttl, Workflow, WorkflowFinish, WorkflowStart, onStart, type BudgetHandler } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowStartTextDto } from "@agboss/core/dto";
import { usd, type Usd } from "@agboss/core/units";
@WorkflowStart({ name: "audit-workflow-start", description: "A request", input: WorkflowStartTextDto })
export class AuditWorkflowStart {}
@WorkflowFinish({ name: "audit-workflow-finish", description: "The request, as is", output: WorkflowStartTextDto })
export class AuditWorkflowFinish {}
@Workflow({
  name: "audit-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(AuditWorkflowStart)
      .toFinish(AuditWorkflowFinish),
  ],
})
export class AuditWorkflow {}
@Budget({ name: "audit-execution-budget", scope: BudgetScope.Execution })
export class AuditExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1);
  }
}
// @snippet
-->

```ts file=src/audit.application.ts
@Application({
  name: "audit-application",
  version: "1.0.0",
  workflows: [AuditWorkflow],
  budgets: [AuditExecutionBudget],
})
export class AuditApplication {}
```

```ts file=src/services/audit-store.service.ts
import { Injectable, type InferEnv } from "@agboss/core";
import { auditEnv } from "../audit.env.js";

@Injectable({ deps: [auditEnv] })
export class AuditStoreService {
  constructor(private readonly settings: InferEnv<typeof auditEnv>) {}

  connectionString(): string {
    return this.settings.databaseUrl.reveal(); // the only way to the value
  }
}
```

The values are resolved once per container and frozen. In a test, `testApp.get(auditEnv)` returns what
the components got. `ApplicationContext` carries no settings: only `name`, `version`, `instanceId`,
`startedAt`, `profiles` and `host`.

## Choosing the values: profiles

The values of a deployment are a [profile](Configuration#profiles-srcconfig-1318): a file
`src/config/<name>.config.ts|yaml` next to the application file, which sets keys of the dictionary
with `configureEnv`. A key it leaves out is read from the process:

```ts file=src/config/dev.config.ts
import { configureEnv, defineConfig } from "@agboss/core";
import { auditEnv } from "../audit.env.js";

export default defineConfig({
  env: configureEnv(auditEnv, { auditUrl: "http://localhost:4000", port: 8080, debug: true }),
});
```

- `createApp(AuditApplication, { profile: "prod" })` — `"prod,economy"` or `["prod", "economy"]`
  layers profiles left to right, a later one wins per key. The default is `dev`; the CLI takes the same
  selection as `--profile <list>`. There is no environment name and no environment file.
- **Tests run on `test`**: `testWith(AuditApplication)` loads `test.config.ts` when it exists, and a
  profile the test names and that has no file fails, listing the ones that exist — a test never
  reaches dev's addresses by accident.
- A test may set a few variables itself: `testWith(AuditApplication, { env: configureEnv(auditEnv, {
auditUrl: "http://audit.test" }) })`. The option takes only `configureEnv(...)` overrides, one or a
  list (one per `defineEnv`, so two dictionaries never collide on a key); `testModule` and the unit
  runners (`testUnit`) take the same. They win over the profile's and the process's values. The
  process-variable map itself is `processEnv`.
- A variable that is not set at start, or is set to a value of the wrong type, fails the start with
  `ConfigError.Environment` (`config.environment`): every problem at once, the message naming the
  rule, the variable and the key — never a value:
  `[environment.missing-variable] DATABASE_URL is not set (databaseUrl)`,
  `[environment.invalid-value] PORT is not an integer (port)`.

## Secrets

- A secret is a `secret("DATABASE_URL")` reference that resolves to a `Secret`; its value comes
  from a process variable, or from a [cloud secret store](#secrets-a-cloud-store-holds-rotating-while-the-application-runs-1619)
  bound to it, with no default. A literal where a secret is expected does not
  compile, and a `Secret` passed where a `string` is expected does not compile — so a secret is never
  hardcoded.
- A `Secret` prints as `***` everywhere it could be printed — `String(…)`, template strings, logs
  (`util.inspect`), JSON (traces), `agboss describe`, error messages; only an explicit `.reveal()`
  gives the value.
- **By default a secret is a process variable.** In Cloud Run a Secret Manager secret is bound to
  the variable at deploy (`gcloud run deploy … --set-secrets=DATABASE_URL=database-url:3`) and
  resolved when the instance starts, and the same code runs locally (`.env`), in CI, Cloud Run and
  Kubernetes. A secret that a profile (`configureSecrets`) or `secret.from(…)` binds to a cloud
  store is fetched from it over the network; no vendor SDK is used.
- **Model provider keys are secrets of the driver, not keys of the application's `defineEnv`** (#1313): a
  `@ModelProvider`'s driver reads its key and base URL as references — `OpenRouterDriver({ apiKey:
secret("OPENROUTER_API_KEY"), baseUrl: env("OPENROUTER_BASE_URL", { default: "…" }) })` — from the
  process when the application starts. A missing key fails the start of an app that calls the provider,
  naming the variable ([Model providers](Model-providers#drivers)); tests script or replay models and need
  none. There is no second way: `env()` / `secret()` (and `defineEnv`) are the only readers of process
  variables (`EnvironmentVariable` is removed, #266).
- **`agboss check` needs no secret and no variable**: it builds the application on placeholders (an
  unset required value is an empty text, `0`, `false`; a secret stays unresolved and fails at
  `reveal()`), so writing types and checking the assembly work on a fresh `npm install`
  (`postinstall`), and it never reads the process: its verdict is the same on every machine. The
  project gate, `agboss gate check`, makes a required variable the process and the profile do not
  set fail; a secret only together with `--models`
  (`[environment.missing-variable] OPENROUTER_API_KEY is not set (apiKey)`); a variable set to a value
  its reference cannot read is `[environment.invalid-value]`.

### Secrets a cloud store holds, rotating while the application runs (#1619)

A profile can say that a secret of the `defineEnv` lives in a store instead of a process variable. The `defineEnv` is
unchanged (`secret("API_KEY")`). `testWith` still reads the process and touches no cloud, and so does a profile, `dev` say, that binds nothing. In `defineConfig({ secrets })`
(or `@Application({ secrets })`, which every profile reads, `dev` included, and a profile's binding wins over per key):

- `configureSecrets(appEnv, store, { apiKey: "prod/api-key" })`; a binding is a secret id, or `{ secretId, jsonKey?, version?, versionId? }`
  (`jsonKey` reads one property of a JSON secret; `version` is an AWS version stage, a Google version or a Vault KV v2 version; `versionId` is an AWS `VersionId`).
  For single-profile apps, `secret.from(store, target, { refreshInterval?, timeout? })` binds a secret directly inside `defineEnv` or a component option (prefetched fail-closed and rotated identically, with no process variable fallback; a profile's `configureSecrets` on the same reference overrides it, while `fromProcess` refuses to unbind a reference that has no process variable).
  One trailing line break of a value is dropped, for a secret saved from a file ends with one; other white space is the secret's own.
  A number read by `jsonKey` must be a whole one JSON holds exactly; store any other as a text.
  A fourth argument `{ refreshInterval, timeout }` sets how often a custom store is asked again, and how long one fetch may take, its login included (default ten seconds for a store of your own; a driver bounds each of its requests by its own `timeout`). Every `refreshInterval` is a duration, `Ttl.Forever`, or an `env.duration("…")` / `env.ttl("…")` read once at the start (a variable that is unset fails the start; the pinning rule below counts neither: only an immutable version pins a key that seals data).
- The stores, from `@agboss/core/cloud`, with no SDK: `AwsSecretsManagerProvider({ region, auth?, endpoint?, refreshInterval?, timeout? })`,
  `GcpSecretManagerProvider({ project, auth?, … })`, `VaultSecretProvider({ address, namespace?, auth, engine?, … })` (KV v1 and v2; a
  static token, the Kubernetes service account's JWT or an AWS IAM login, renewed before its lease ends), or your own `SecretSourceProvider`
  (`resolve(target, { fetch, clock, signal })` returning `{ value, ttl?, version? }`). `auth` is the `AwsAuth` / `GcpAuth` of #1618.
- The start fetches every bound secret before anything else starts; one that cannot be had fails it with
  `[environment.secret-fetch-failed] apiKey: <store> answered an error for <id> (status 503)` — the key, the store, the id and the
  status, never what the store said.
- `secret.reveal()` stays synchronous and gives the value of the moment. A refresh runs every `refreshInterval` (default fifteen
  minutes), or sooner at 80 % of the time a lease gives (Vault's `lease_duration`, your own store's `ttl`); `Ttl.Forever` fetches once,
  and a secret pinned to an immutable version is fetched once whatever the interval. It runs on the application's `Clock`, ten percent jittered. A store that is down keeps the value in hand, warns
  (`environment.secret-refresh-failed`) and is asked again after 1 s, 2 s … up to 30 s. A 401 from a model provider (Bedrock's 403 of a bad credential, Google's 400 of an API key that is not valid or of an `invalid_grant`) refreshes the key
  once, however many calls were refused; `secretInvalidate(secret)` says the same by hand. `app.close()` stops every timer.
- A key a `@DatabaseStorage` seals data under (`piiSecret`, `idempotencySecret`, their previous ones, `anonymisationSecret`) and a PII
  policy's key must be pinned by an **immutable version** (`[storage.rotating-encryption-secret]`): an exact `versionId` on AWS, a numeric
  `version` on Google and Vault KV v2, an explicit `version` of a store of your own (never `latest`; a store that knows better says so in
  `isImmutableVersion`). A stage (`AWSCURRENT`), `latest`, an alias and `Ttl.Forever` alone are no pin — `Ttl.Forever` stops the polling
  of one instance, but every pod that starts after a rotation reads the new value. Such a key is rotated by a rollout through `previous…Secret`.
  Such a key is asked for once, whatever the interval, and keeps the value of the start whatever else is refreshed.
  A store that holds it with white space around it refuses the start. **A key already in use that ends with a line break** (a Kubernetes secret made
  from a file) is not moved to a store, and never stored without the line break: that is another key, which opens nothing sealed before. It stays in
  its variable, to the letter, or is rotated from there — `previousPiiSecret: secret("PII_KEY")` still read from the process, `piiSecret` a new key
  bound to the store — and what was sealed under it still opens.
  Keep that version alive as long as the data sealed under it: Vault KV v2 deletes all but the last ten versions unless `max_versions` is raised, and AWS
  may delete a version with no stage label, so give it a label of its own.
  One variable is one secret: bound twice to different secrets, or bound and also read from the process by another reference (`secret(…)` or a
  plain `env(…)`), it refuses the start; and a storage key may not be the same secret as another component's key (`[storage.secret-shared]`): two checks, listed
  in [What is compared](#what-is-compared).
- What a driver holds of a store rotates as the key does: its further secrets and the secrets of its headers are read at every call, so one model kept for the life of the application sends the new value, and a 401 (or Bedrock's 403 for a bad credential)
  refreshes the credential the request carried, naming the value it was refused (a refusal of a value the secret has moved on from is ignored; at most
  one fetch a second, and none sooner than its backoff ends while the store fails). A header secret beside it, or a key the refused token was made from, is fetched again too and served meanwhile: nobody refused it.
  An error answer that echoes one of these values comes back with `[key]` in its place: in its body, its status text and its headers, as it is, without its outer
  white space, escaped in JSON or percent-encoded, and the token of the `Authorization` header and an AWS session token as they were sent. So does an error a transport throws (its
  texts and its causes), and an error told inside an accepted answer (`event: error`, an `error` that holds something); what a model writes is never changed. The limits: another
  transform of a secret (a part, a hash, a base64 the request did not send), a value of fewer than eight characters (`none`, `1234`: a word an answer has of its own), and an error
  event that says only more than 64 KiB after the secret that it is an error. An event that holds one of these values goes on once it has ended or has said that it is an error; every other event goes at once. A key that cannot be renewed is the provider's failure (`ModelProviderFailureError`), not a configuration error.
- The headers of an MCP server and of an A2A agent (`headers` of `@McpServer` and `@A2AAgent`) are read at every request, so a rotated value is the next request's.
  A `401` of the server's authentication fetches the secret again. A `401` does not prove that the server did nothing, so what is sent once more, when the store gives another
  value, is a request that only reads or asks again for the same (`initialize`, `tools/list`, an agent card, `getTask`, `cancel`), and a call that goes to an AGBoss application, which deduplicates
  it. It is the caller who says so, with `target: { application }`, never the server's card or headers: a message to such an agent, and a call of a tool of such a server, both signed by the mesh and made in an execution. It is the same body, so the same
  message id and idempotency key (`messageId`, `_meta.callId`), one call in the execution's record, one charge. Every other message and tool call goes once: it fails as one that may have run, and the next call has the new credential. Nothing else is sent twice: not another status, a timeout or a dropped connection, not an answer that began, not a
  `401` that answers the JSON-RPC message itself (it names the message's `id`, alone or in a batch, whatever its content type), is an event stream, does not parse, is longer than 16 KiB or
  refuses the mesh's envelope (`mesh.*`), and nothing once the caller has left or the call has timed out. A request whose headers `getHeaders()` makes only after the call has ended is not sent at all.
  `getHeaders()` is asked again for the second request; an `Idempotency-Key` or `X-Idempotency-Key` it gives stays the first one's. When the second request cannot be made or never leaves, the
  refusal of the first one is the answer: the call may have run. To lose no call to a foreign server at a rotation, let the store keep the old value valid for one `refreshInterval`. An error answer
  comes back without the secrets, as a model provider's does.
- A connection that lives long: a **stdio** server is a process, and keeps the `args` and `env` it was started with, so a rotation needs a restart of the application. Over
  **HTTP** the session goes on, each request with the value of the moment; an open stream (MCP's `GET`, an A2A subscription) keeps the credential it was opened with until it ends, and is
  opened again with the new one. A server that ends its session with the old credential fails the calls (`McpError.Unavailable`) until the application is started again.
- The mesh's keys are read once and never rotate live: a new `signingKey` at one side only would be refused by every peer that does not list it. Rotate them by
  overlap: first every peer lists the old and the new public key (`verifyKeys`), then the new `signingKey` is rolled out, then the old key is taken off the lists
  ([Trusted peers](A2A#trusted-peers--signed-envelopes-398-pr-2)).
- The keys of `S3Driver` held in secrets are read at every request too. Keys the service refuses as expired (`ExpiredToken`, `InvalidToken`) are fetched
  again and, when the store gives others, the request goes once more, signed with them; the wait for the store lasts one `commandTimeout` at most, and the second request has a limit of its own.
  Any other `401`, `InvalidAccessKeyId` and `SignatureDoesNotMatch` fetch the keys again for the next request and fail this one: a `401` may come from a proxy after the bucket stored the file, and a file
  erased since must not be written again. Nothing else is sent twice. Keys the store
  cannot renew are not used: `StoreError.CredentialsUnavailable`. Give the key id and its secret as two JSON keys of one secret, so both rotate in one fetch.
- What else is read once needs a restart after a rotation: the address of a server, a bucket's.
- A command reads the bound secrets of the selected profile, as the application does, and fails when a store cannot give one: it never opens the database a variable of the
  shell names instead. `agboss db …` and the database check of `agboss doctor` fetch only what the database's driver names, so a role that may read that secret and no other is
  enough for a migration. `agboss rag index`, `agboss executions …`, the readiness check of `agboss doctor` and the commands that mine or generate eval cases from past executions
  fetch every bound secret: their role must be allowed to read each.
- What the framework reads by variable name — the storage's keys, a PII policy's — and a database password a store package reads from its
  plain `env[variable]` is the value of the start: a rotated database password needs a restart. A login that rotates live is a
  `DatabaseAuthProvider` ([Core-Storage-Clock-And-Ids](Core-Storage-Clock-And-Ids)).
- A test reads the process and calls no cloud: `testWith` and `createTestAppWith` ignore the bindings unless they pass `cloudSecrets: true`. A profile
  takes a key back from the application's binding with `configureSecrets(appEnv, fromProcess, { key: "-" })`. The stores have a transport of their
  own (`secretsFetch`), never the model providers' `providerFetch`.
- `agboss describe` (and `describe --json` under `application.secrets`) prints the store and the secret ids (never a value) — a Vault as `vault https://vault.internal:8200 (secret/agboss/llm#key) via token`: the origin of its address (never a login, a path or a query written in the URL; an `env(…)` as `$VARIABLE`), the engine's mount with the id, and how it logs in —, `pinned` for an immutable version and `asked once` for `Ttl.Forever`. See [ADR-0049](ADR-0049-Profile-bound-rotating-secrets-and-IAM-database-pools).

### What is compared

A key that seals stored data and any other component's key are never one secret (`[storage.secret-shared]`). Two versions of one secret among the
storage's own keys are a rollout, and allowed.

**By the place, in any version**, at assembly and again at the start with every `env(…)` read:

| Store               | One secret when these are the same                                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS                 | the region and the name. An ARN counts as its name; every endpoint on AWS's own domains (public, dual-stack, FIPS, VPC) is one. Two accounts are two secrets when both are told: by an ARN, or by the `roleArn` a name is asked under |
| Google              | the project as it is written, the secret's id, and the endpoint (the default one left out or written)                                                                                                                                 |
| Vault               | the address without its last dot, and one path of the namespace, the mount and the id, however it is shared out among them; KV v1 and v2 alike                                                                                        |
| a store of your own | its `kind`, its `describes` and the secret's id                                                                                                                                                                                       |

A key with no `jsonKey` overlaps every field of its secret.

**By the value**, once at the start, before anything is built: a sealing key that equals, is inside, or is a field of another bound secret; and one a
store holds against the secrets the process holds. Only the versions that start read are compared, and not again at a refresh. The refusal names
the bindings, never a value.

**Not told by the place**, because only a request could tell:

- a Google project's number and its id; Google's regional and mTLS endpoints;
- a host name of your own that leads to a store: private DNS, a proxy, an IP address, another node or replica of a Vault cluster;
- a copy: under another id, in another store, or an AWS replica in another region;
- an ARN without its six-character ending, when the name itself ends in a hyphen and six characters.

For these the value alone is left, and it finds nothing when the two bindings read two versions: a sealing key pinned to version 3 beside a model
key that reads the newest. Write one secret in one way, and give a sealing key a secret of its own.

## The PII key

The application's PII key (#120, #1301, #1321) is a `Secret` of its **database storage**:
`@DatabaseStorage({ piiSecret: secret("PII_PSEUDONYM_KEY") })` (rotated with `previousPiiSecret:
secret.optional("…")`), read from the process when the application starts — never a key of
`defineEnv`, never made up by an instance.

- **What uses it:** the `tokenize()` HMAC of `sensitive` fields, of a project's own detectors
  (`PiiPolicyHandler`) and of every `@PiiPolicy` without its own `secret`; every use has a key of its
  own, derived by HKDF ([Guards → the PII key hierarchy](Guards#the-pii-key-hierarchy)).
- **Why it is shared:** every instance uses the same key, so one value gets one token on every
  machine, and logs and traces from different machines match.
- **Precedence:** a policy's own `secret` wins.
- **Its variable is its own:** the variable of `piiSecret`, `previousPiiSecret`, `idempotencySecret`,
  `previousIdempotencySecret` or `anonymisationSecret` may not be read by anything else the application holds — a model
  provider's `apiKey`, the mesh's `signingKey`, a PII policy's key, any other `secret(…)` / `env(…)`
  of a component, a driver or `deps: [defineEnv]` — `[storage.secret-shared]` at assembly: rotating a
  provider's key must never change every stored token and fingerprint. Two providers on one key are fine.
  A secret comes from the process only: a profile's `configureEnv` and a test's `env` refuse one.
- **At start:** a `tokenize()` rule or action, or a `sensitive: PiiAction.tokenize()` field, with no
  key to make its token fails the start with `[pii.secret-required]`, naming the policy or the
  `Dto.field` — no storage supplies one, `InMemoryDatabaseStorage` included. `mask()` needs no key.
- **Tests:** `testWith` has a fixed test key (refused under `NODE_ENV=production`), so a project's
  tests need no variable; `createApp` and the CLI never do.
- **Short secrets (#1843):** a secret whose trimmed value is shorter than 8 characters cannot be
  scrubbed from echoed provider responses. Both application start and `agboss doctor` warn with
  `environment.short-secret-unscrubbed`, naming the field and variable, never the value.

See [Guards → PII policies](Guards#pii-policies) and [Upgrading to 0.1.1](Upgrading-to-0.1.1).

## The CLI

Each loads the application of `package.json` (`"agboss": { "application" }`, or `--application <path>`, [CLI](CLI#the-application-and-its-starts-268)) and takes the selection of profiles as `--profile <list>`.

| Command                       | What it does with the variables                                                                                                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agboss check`                | creates what every workflow's start creates, on placeholders, and lists the process variables the application needs: names only, `value` / `secret`, never a value and never whether the process sets it (it reads no process variable) |
| `agboss gate check <trigger>` | creates the same components on the process's variables and fails (exit 7) on a required one that is unset, naming it, never a value (a secret's only with `--models`)                                                                   |
| `agboss describe`             | shows the application; a secret is masked as `***`, no keys                                                                                                                                                                             |

```
the application needs 4 process variables:
  AUDIT_URL     value
  DATABASE_URL  secret
  PORT          value, has a default
  DEBUG         value, has a default
```

It is the list for `--set-env-vars` / `--set-secrets` at deploy (#268): `has a default` and
`optional` may stay unset; the names in a secret manager are not known to the framework and are not
printed. The list is part of the [check report](CLI#the-check-report-268).

Related: [Configuration](Configuration) (profiles and the `defaults` cascade), [App](App) (`createApp` options),
[Testing](Testing).
