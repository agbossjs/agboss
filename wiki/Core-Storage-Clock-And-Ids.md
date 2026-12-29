# Storage, the Clock and ids in @agboss/core

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

Where the durable rows go is one **storage component** (#1321): `@DatabaseStorage({ driver, auditLogTtl,
ledgerEntriesTtl, … })` names a driver and every store of the database — records, ledger, pauses, leases,
trees, rate limits, checkpoints, the child queue, the fenced effect, the outbound calls, the audit log,
mesh requests, A2A tasks — is created by it over one connection per storage, never listed one by one.
The core ships `SqliteDriver({ path })` (and `SqliteDriver.inMemory()` for tests): WAL, `busy_timeout`,
every atomic operation in `BEGIN IMMEDIATE`, time from the framework's clock. `maxErasureRewrite` (256 MB by default) is the largest
file that an erasure rewrites ([Erasure](Erasure#files-of-sqlite)). The application takes it as
`storage: StoreStorage` (or `{ database, cluster?, objects? }` with a `@ClusterStorage` and an
`@ObjectStorage` beside it); none → `InMemoryDatabaseStorage`, nothing written to the home folder and
an assembly warning. The two secrets of the application — the PII key and the idempotency key — are fields
of the storage (`piiSecret`, `idempotencySecret`, read as `secret(…)`; rotation by `previous…`), and
`auditLogTtl` / `ledgerEntriesTtl` are required, like a workflow's `historyTtl`. With a file storage
`--thread` sees what earlier processes wrote, a pause survives a
restart, and another instance on the file recovers a run whose process died; tests run on
`SqliteDriver.inMemory()`. One file serves one machine (Wiki → Several-instances):

<!-- snippet-context
import { DatabaseStorage, SqliteDriver, defineEnv, env, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";
-->

```ts
// storages/job-scout.database-storage.ts — the file is read from the environment when the application starts
const databaseEnv = defineEnv({
  path: env("AGBOSS_SQLITE_PATH", { default: ".agboss/job-scout.sqlite" }),
});

@DatabaseStorage({
  name: "job-scout-database-storage",
  driver: SqliteDriver({ path: databaseEnv.path }),
  auditLogTtl: hours(24 * 30),
  ledgerEntriesTtl: hours(24 * 30),
  piiSecret: secret("PII_PSEUDONYM_KEY"),
})
export class JobScoutDatabaseStorage {}

// @Application({ …, storage: JobScoutDatabaseStorage })
```

**Several machines: PostgreSQL** (#482, #483). Pods on different machines share no file; they
share one PostgreSQL database through [`@agboss/postgres`](https://github.com/agbossjs/postgres), a
package of its own released with the core (its version is the core's, its peer dependency
`@agboss/core` of that version). It ships a `PostgresDriver`, the same `@DatabaseStorage` component with
another driver — one `pg` pool per instance, a store for every contract above:

```sh
npm install @agboss/postgres
```

```ts no-check: @agboss/postgres is a package of agbossjs/postgres, not installed in this repository
import { DatabaseStorage, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { PostgresDriver } from "@agboss/postgres";

@DatabaseStorage({
  name: "job-scout-database-storage",
  driver: PostgresDriver({ url: secret("DATABASE_URL") }),
  auditLogTtl: hours(24 * 30),
  ledgerEntriesTtl: hours(24 * 30),
  piiSecret: secret("PII_PSEUDONYM_KEY"),
})
export class JobScoutDatabaseStorage {}
```

The schema is created by the package's versioned migrations, run before the new version starts —
`agboss db migrate` (a Kubernetes Job) applies them; a second run changes nothing, and an instance never
starts on a database older or newer than its package (the PostgreSQL store's own
`PostgresSchemaMissingError` and `PostgresSchemaTooNewError`; SQLite's are `StoreError.SchemaMissing` / `SchemaTooNew`). Every pod's pool counts against the server's `max_connections`; a lease's
expiry is decided by the database's own `clock_timestamp()`, so the pods' clocks may disagree.
Wiki → Running-on-PostgreSQL has the whole setup, its limits and how the stores are proved
(`storeConformance` and `faultSuite` against a real PostgreSQL).

**Time is the application's `Clock`** (#262, infrastructure like the stores): every time the
framework reads (the ledger's day, records, leases) and every wait it makes (lease renewals,
recovery, the shutdown timeout, a tool's `timeout`, model call timeouts, retry backoff,
`Retry-After` pauses) goes through it — the system's clock unless `@Application({ providers })`
lists a class that `extends Clock`. A component that needs the time injects it; `testWith` runs
every test on a `VirtualClock` (`@agboss/core/testing`), moved by `await clock.advance(seconds(30))`
without real waiting. Direct time in the framework (`Date.now()`, `new Date()`, `setTimeout`, …)
fails lint (`agboss/no-direct-time`):

```ts
// services/reminder.service.ts — the time comes from the application's Clock, never Date.now()
import { Clock, Injectable } from "@agboss/core";
import { seconds } from "@agboss/core/units";

@Injectable({ deps: [Clock] })
export class ReminderService {
  constructor(private readonly clock: Clock) {}

  async remindLater(): Promise<Date> {
    await this.clock.sleep(seconds(30)); // in a test: await clock.advance(seconds(30))
    return this.clock.now();
  }
}
```

A service may also depend on a store port itself — `@Injectable({ deps: [RateLimitRepository] })` takes
a slot of a limit shared by every instance (#1559) — and `agboss check` passes it: the store's own
dependency on the runtime's time (the clock leases and rate limits fence on, #884) is registered by the
application's container, not by you. That clock has no public token and needs none: your component asks
for `Clock`, the business time.

**Ids are the application's `IdGenerator`** (#313, infrastructure like the `Clock`): every thread id
the framework mints (`app.execute` without a `threadId`) and every execution id — roots, children,
recursion levels — comes from it; a caller's own `threadId` is used as given, a recovered execution
keeps its id. The built-in `RandomIdGenerator` gives random UUIDs (the formats before #313) unless
`@Application({ providers })` lists a class that `extends IdGenerator`; it is created before the
stores that inject it (`deps: [IdGenerator]`), so it may not depend on the contexts. `testWith`
makes them deterministic — `thread-1`, `thread-2`, …, `execution-1`, … per test
(`SequentialIdGenerator`, `@agboss/core/testing`) — unless the application lists its own. A `pauseId` never
comes from it: it is an answer credential, a random 128-bit token.

```ts
// config/prefixed-id.generator.ts — listed in @Application({ providers: [PrefixedIdGenerator] })
import { randomUUID } from "node:crypto";
import { IdGenerator, Injectable } from "@agboss/core";

@Injectable()
export class PrefixedIdGenerator extends IdGenerator {
  override newThreadId(): string {
    return `thr_${randomUUID()}`;
  }

  override newExecutionId(): string {
    return `exe_${randomUUID()}`;
  }
}
```

## Database IAM login (#1619)

`@agboss/core/stores` gives a store package the tokens of a cloud login, signed with no SDK: `RdsIamAuth({ region, hostname?, port?, username?, auth? })`
(RDS and Aurora; the host, port and user come from the driver's url), `RedisIamAuth({ cloud: "aws", region, clusterName, userId, serverless?, auth? })` and
`RedisIamAuth({ cloud: "gcp", auth? })` (ElastiCache, `serverless: true` for a serverless cache, and Memorystore, whose user is always `default`), `CloudSqlIamAuth({ auth? })` (the `sqlservice.login` scope, whatever
scopes `auth` names) and `MongoIamAuth({ kind: "aws-iam", region, auth? } | { kind: "oidc", tokenProvider })`, whose `mechanism` is
`"aws-iam"` (the source gives keys, `credentials()`) or `"oidc"` (a token of any other provider here).

Each is a frozen descriptor; the driver resolves its settings at start and asks `createSource` for one `DatabaseAuthSource` per pool:
`token()` (single-flight, renewed five minutes before it ends), `peekToken()`, `warm()`, `rejected(token)` (the server refused it: dropped, the next connect asks
for another), `remainingMs()` (how long it still lives) and `nextRefreshInMs()`. A token's life is what the cloud gave (an RDS or ElastiCache token is valid for 900 s, AWS's own number), never more
than the keys it is signed with. A login that cannot be had is `StoreError.DatabaseAuthFailed` (`store.database-auth-failed`, `provider`, the
failure as its `cause`); a failed exchange is backed off, never retried in a loop. A pool recycles connections by a lifetime derived from the
token's, so open connections and the transactions on them finish on the credential they began with. The store packages take these in
[#1628](https://github.com/agbossjs/agboss/issues/1628). See [ADR-0049](ADR-0049-Profile-bound-rotating-secrets-and-IAM-database-pools).
