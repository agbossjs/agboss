# Several instances

An application may run as several instances (processes, machines) over shared stores: any instance
continues an execution another one paused, and two instances never move one execution tree at the
same time. This page says what is shared, how a tree is moved by one instance at a time (its
**lease**), and how to test it (#265). What exactly is guaranteed, under which assumptions, and what
proves it: [Guarantees](Guarantees).

## What is shared — the stores to replace

Every store is an [infrastructure contract](App#infrastructure) with a built-in **in-memory**
default, listed only in `@Application({ providers })` and found by inheritance. In memory nothing
is shared between instances and nothing survives a restart, so with more than one instance list a
shared implementation of each:

| Contract                        | Shared because                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `BaseCheckpointSaver`           | a pause made on one instance is resumed on another                                                                    |
| `PausedExecutionRepository`     | the same; a pause goes `Pending → Resolved` once, whichever instance answers it                                       |
| `ExecutionRecordRepository`     | threads, owners and records are the application's, not an instance's                                                  |
| `CostLedgerRepository`          | budgets count the spend of every instance                                                                             |
| `ExecutionLeaseRepository`      | one holder per execution tree (below)                                                                                 |
| `ExecutionTreeRepository`       | the shared state of one request, read by its executions on any instance                                               |
| `RateLimitRepository`           | a model provider's limit, its 429 pause and its circuit breaker hold on every instance (#266)                         |
| `MeshRequestRepository`         | a trusted mesh request answered once, whichever instance its repeat reaches (#398)                                    |
| `ChildExecutionQueueRepository` | a child launched with `ChildPlacement.AnyWorker` is claimed by one instance, whichever (#333)                         |
| `ExecutionAuditLogRepository`   | the audit log is read through the public API whichever instance took a lease over (#501, [below](#the-audit-log-501)) |

Where the durable rows go is one **storage component** (#1321): a `@DatabaseStorage({ driver, … })` named
in `@Application({ storage })`. The core ships a **SQLite** driver, `@agboss/postgres` and `@agboss/mongodb`
a **PostgreSQL** and a **MongoDB** one ([below](#postgresql--several-instances-on-several-machines)),
`@agboss/redis` a `@ClusterStorage` driver; a project writes its own driver or a store of its own
(`extends` the contract, [below](#your-own-implementation)).

## SQLite — several instances on one machine

| Contract                        | Store the SQLite driver creates       | Tables                                                                                         |
| ------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `BaseCheckpointSaver`           | the driver's own (internal)           | `checkpoints`, `checkpoint_writes`                                                             |
| `PausedExecutionRepository`     | `SqlitePausedExecutionRepository`     | `paused_executions`                                                                            |
| `ExecutionRecordRepository`     | `SqliteExecutionRecordRepository`     | the Turn tables (`threads`, `terns`, …)                                                        |
| `CostLedgerRepository`          | `SqliteCostLedgerRepository`          | `cost_ledger`, `cost_ledger_max_spend`                                                         |
| `ExecutionLeaseRepository`      | `SqliteExecutionLeaseRepository`      | `execution_leases`                                                                             |
| `ExecutionTreeRepository`       | `SqliteExecutionTreeRepository`       | `execution_tree_keys`                                                                          |
| `RateLimitRepository`           | `SqliteRateLimitRepository`           | `rate_limit_slots`, `rate_limit_window_entries`, `rate_limit_pauses`                           |
| `MeshRequestRepository`         | `SqliteMeshRequestRepository`         | `mesh_requests`                                                                                |
| `ExecutionHistoryRepository`    | `SqliteExecutionHistoryRepository`    | `execution_history` ([Execution history](Execution-history))                                   |
| `ChildExecutionQueueRepository` | `SqliteChildExecutionQueueRepository` | `child_execution_queue` ([below](#children-on-any-instance-333))                               |
| `ScheduleRepository` | `SqliteScheduleRepository` | `agboss_schedules`, `agboss_schedule_fires` ([Schedules](Schedules)): one instance at a time evaluates a schedule |
| `OutboundCallRepository`        | `SqliteOutboundCallRepository`        | `outbound_calls`, and the idempotent write's marks ([below](#calls-that-leave-the-system-505)) |

Every row carries the tenant (#261): the threads and the records `tenant_id`, `paused_executions`
is keyed by `(tenant_id, thread_id)`, a checkpoint and its writes are tagged with the run's tenant,
the leases and tree keys are keyed by it; a file written before tenants is migrated on first use,
its rows in the tenant `"default"`.

**Upgrading the file** (#1104): the file carries its schema version (table `agboss_schema`; 0.1.0
wrote none, so a file without it is a 0.1.0 file). The first process of a newer build migrates and
stamps it; a build older than the stamp refuses the file at open (`StoreError.SchemaTooNew`,
`store.schema-too-new`) before it writes a row. The published 0.1.0 never reads the stamp and cannot
be refused, so the sequence is the same as for the other stores: **stop every process of the old
version, then start the new one** ([ADR-0044](ADR-0044-Expand-contract-online-store-migrations): a step that
is `online-safe` needs no stop). A
0.1.0 process left running writes pauses without a channel (a page filtered by channel still finds
them, and the column is filled at the next open) and does not take part in the cancel's fence.

No store is listed one by one: the driver creates them all over one connection (a store the storage
does not provide is not needed). They are built on `node:sqlite` (no native driver to install; the
checkpoint saver is our own `BaseCheckpointSaver`, serializing with LangGraph's `serde`, and not public)
and share **one file**: the driver's `path` (`SqliteDriver({ path })`, read from the environment with
`defineEnv` / `env("AGBOSS_SQLITE_PATH")` when the application starts; `SqliteDriver.inMemory()` for
tests). An empty path fails the start naming it.

<!-- snippet-context
import { DatabaseStorage, SqliteDriver, defineEnv, env, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";
-->

```ts
// storages/job-scout.database-storage.ts — one file per machine; tests: SqliteDriver.inMemory()
const databaseEnv = defineEnv({
  path: env("AGBOSS_SQLITE_PATH"),
});

@DatabaseStorage({
  name: "job-scout-database-storage",
  driver: SqliteDriver({ path: databaseEnv.path }),
  auditLogTtl: hours(24 * 7),
  ledgerEntriesTtl: hours(24 * 7),
  piiSecret: secret("PII_PSEUDONYM_KEY"),
})
export class JobScoutDatabaseStorage {}

// job-scout.application.ts: @Application({ …, storage: JobScoutDatabaseStorage })
```

- **One connection per application instance**, shared by its SQLite stores and opened when the
  first one is created; two instances (two processes, or `testWith(App, { instances: 2 })`) open
  two connections to one file. The file is in WAL mode (readers never block the writer) with a
  `busy_timeout` of 5 s while it opens (startup is synchronous), then 0: an operation that meets another
  process's lock — a `runOnce` of another instance holds `BEGIN IMMEDIATE` for up to 15 s — waits for it
  **asynchronously** (a jittered growing pause, never blocking the event loop), up to 20 s (the hold cap and
  5 s), and then fails with `StoreError.LockTimeout` (nothing was applied; a retry is safe) — it never hangs.
  The wait is shorter than the 30 s lease, which is checked at start (`ConfigError`), so a renewal that
  waits through a whole hold still lands before the lease lapses. Several instances may
  open one new file at once: the switch to WAL, which SQLite can refuse at once on a fresh file,
  is tried again within the busy timeout (#911) — the whole open, SQLite's own waits included, is
  bounded by it (the tries run with SQLite's `busy_timeout` at 0, set once the switch is done). A store's
  own startup work — the record store's migration, `SqliteConnection.ensureSchema` — is synchronous too: it
  waits for another process's write lock for the same 5 s, then `busy_timeout` is 0 again, and past the 5 s
  it fails with `StoreError.LockTimeout` (#1317), never at once with a raw "database is locked" (an instance
  that started beside a writer would not start). The
  connection is closed in `onDestroy` when the instance stops. `SqliteConnection` is the DI token
  of that connection (a subclass names it in its `deps`, [below](#extending-a-sqlite-implementation));
  the container creates it — project code never constructs it.
- **Which errors are of unknown outcome** (#1017). SQLite answers in the process, so a statement
  either ran or threw; the one window is the commit. A COMMIT that fails with anything but
  `SQLITE_BUSY` or `SQLITE_CONSTRAINT` (a deferred foreign key) is `StoreError.OutcomeUnknown`
  (`source: Transport`, the cause the driver's error): `SQLITE_IOERR` and its extended codes
  (`_FSYNC`, `_WRITE`, …), `SQLITE_FULL`, `SQLITE_NOMEM`, `SQLITE_INTERRUPT`, `SQLITE_PROTOCOL`, any
  other — the journal's or the WAL's sync may have failed before or after the commit point, and
  the caller cannot tell, so when unsure it is unknown. `SQLITE_BUSY` and `SQLITE_CONSTRAINT` at
  COMMIT leave the transaction open (SQLite documents it): it is rolled back, nothing was applied —
  an ordinary error. A failure of any statement before the COMMIT is rolled back — ordinary,
  whatever its code. One single write outside a transaction (its commit is implicit) that fails
  with `SQLITE_IOERR` is unknown; any other code is the statement's own refusal. A read never is.
  The in-memory stores have nothing to classify: they cannot fail after a partial apply.
- **Atomic operations** — a lease `acquire`, a slot `acquire`, `saveIfAbsent`, a pause
  `Pending → Resolved`, a ledger counter — run in one `BEGIN IMMEDIATE` transaction, so of two
  instances exactly one wins; `renew` / `release` and the records' compare-and-set write are one
  statement each.
- **Time comes from the application's `Clock`** (#262, [Testing → The clock](Testing#the-clock)),
  never from SQLite (`expiresAt`, the ledger's UTC day are parameters), so `clock.advance(…)` moves
  SQLite leases in tests like in-memory ones.
- `node:sqlite` is synchronous: a transaction is one group of statements with no `await`. A lock of
  another process is never waited for inside SQLite (that would block the loop): the call is tried
  again asynchronously until the lock-wait deadline. Code that uses `connection.transaction()` outside a
  repository operation runs it through `connection.serve(…)` for the same wait. In a custom SQLite
  repository every statement after an `await` must run through `connection.serve(…)`: outside it the
  statement fails at once, every time (#1317).
- With them, what one process wrote is there for the next: `agboss run` / `chat --thread <id>`
  continue a thread after a restart, `agboss eval` reads the records of
  earlier runs (a workflow run on its own uses the infrastructure its application lists), a pause
  is resumed after a restart, and another instance on the file recovers a run whose process
  died ([Recovery](#recovery)). [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout) lists all seven (the storage's path in dev:
  `.agboss/job-scout.sqlite`, or `AGBOSS_SQLITE_PATH`); in this repository flow-patterns' two
  applications list them between them (`.agboss/flow-patterns.sqlite`).

### Extending a SQLite implementation

A SQLite implementation is a class like any other: a project `extends` it, `override`s what it
changes and lists the subclass **instead of** it (both listed → `[di.ambiguous-implementation]`).
The subclass takes the base class's dependencies first — every one a public token (#265 S70):
`SqliteConnection`, the application's `Clock`, for the leases, the rate-limit slots and the records
the `ApplicationContext` (its `instanceId` is the holder of what this instance takes), and for the
records the application's `IdGenerator` (#313: a new thread's id):

| Implementation                                                                                                                                                           | Its `deps`                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `SqliteExecutionTreeRepository`, `SqliteMeshRequestRepository`, `SqliteCostLedgerRepository` (#261 PR 5: each counter's period is named by the runtime from the `Clock`) | `[SqliteConnection]`                                         |
| `SqlitePausedExecutionRepository`                                                                                                                                        | `[SqliteConnection, Clock]`                                  |
| `SqliteExecutionLeaseRepository`, `SqliteRateLimitRepository`, `SqliteChildExecutionQueueRepository`                                                                     | `[SqliteConnection, Clock, ApplicationContext]`              |
| `SqliteExecutionRecordRepository`                                                                                                                                        | `[SqliteConnection, Clock, ApplicationContext, IdGenerator]` |

<!-- snippet-context
import type { ExecutionLease } from "@agboss/core";
@Injectable()
export class LeaseAuditService {
  taken(_lease: ExecutionLease): void {}
}
-->

```ts
import {
  ApplicationContext,
  Injectable,
  SqliteExecutionLeaseRepository,
  StoreClock,
} from "@agboss/core";
import { SqliteConnection } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";

/** The SQLite leases, each one taken written to the audit log as well. */
@Injectable({ deps: [SqliteConnection, StoreClock, ApplicationContext, LeaseAuditService] })
export class AuditedSqliteExecutionLeaseRepository extends SqliteExecutionLeaseRepository {
  constructor(
    connection: SqliteConnection,
    clock: StoreClock,
    applicationContext: ApplicationContext,
    private readonly leaseAuditService: LeaseAuditService,
  ) {
    super(connection, clock, applicationContext);
  }

  override async acquire(
    tenantId: string,
    rootExecutionId: string,
    lease: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    const taken = await super.acquire(tenantId, rootExecutionId, lease);
    if (taken !== undefined) this.leaseAuditService.taken(taken);
    return taken;
  }
}
```

The subclass takes its file from the application's `@DatabaseStorage` (it is listed instead of its base
class in a storage's place, never beside `storage`: `[storage.providers-conflict]`; with no storage it fails
the start naming the missing `@DatabaseStorage`) and shares the instance's one connection. The records the same way (#313) — a new thread's id comes from the
`IdGenerator` it passes on ([App → Infrastructure](App#infrastructure)):

<!-- snippet-context
@Injectable()
export class ThreadAuditService {
  created(_threadId: string): void {}
}
-->

```ts
import {
  ApplicationContext,
  Clock,
  IdGenerator,
  Injectable,
  SqliteExecutionRecordRepository,
  type NewThread,
} from "@agboss/core";
import { SqliteConnection } from "@agboss/core/stores";

/** The SQLite records, each new thread written to the audit log as well. */
@Injectable({
  deps: [SqliteConnection, Clock, ApplicationContext, IdGenerator, ThreadAuditService],
})
export class AuditedSqliteExecutionRecordRepository extends SqliteExecutionRecordRepository {
  constructor(
    connection: SqliteConnection,
    clock: Clock,
    applicationContext: ApplicationContext,
    idGenerator: IdGenerator,
    private readonly threadAuditService: ThreadAuditService,
  ) {
    super(connection, clock, applicationContext, idGenerator);
  }

  override async createThread(thread: NewThread): Promise<string> {
    const threadId = await super.createThread(thread);
    this.threadAuditService.created(threadId);
    return threadId;
  }
}
```

## PostgreSQL — several instances on several machines

What a platform must provide for this — the grace, the probes, the clocks, a shared database — and
the settings on Kubernetes, ECS, Cloud Run, Container Apps and Nomad: [Deploying on Kubernetes](Deploying-on-Kubernetes).
The whole cycle on kind — backlog, scale-out, a killed and a frozen pod, scale-in — verified from
state: agbossjs/agboss-examples `14-kubernetes-postgres-scaling` (#487).

[`@agboss/postgres`](https://github.com/agbossjs/postgres) (#482, #483) implements every store on
one PostgreSQL database, for pods on different machines with no shared disk. With all of them
listed, a whole application runs on PostgreSQL alone: nothing of it is per pod. Each store is
listed in `@Application({ providers })` like a SQLite one; they share one `pg` pool per instance
(`PostgresConnection`, the URL a `secret(…)` of `PostgresDriver({ url })`).

| Contract                        | PostgreSQL implementation               | Shared across pods                                                     |
| ------------------------------- | --------------------------------------- | ---------------------------------------------------------------------- |
| `BaseCheckpointSaver`           | `PostgresCheckpointSaver`               | checkpoints (LangGraph's `PostgresSaver` on the shared pool)           |
| `PausedExecutionRepository`     | `PostgresPausedExecutionRepository`     | a pause made on one pod is answered on another                         |
| `ExecutionRecordRepository`     | `PostgresExecutionRecordRepository`     | threads, records, scores, summaries                                    |
| `ExecutionLeaseRepository`      | `PostgresExecutionLeaseRepository`      | one holder per tree, fenced by epoch; a dead pod's tree is taken over  |
| `ExecutionTreeRepository`       | `PostgresExecutionTreeRepository`       | the shared state of one request                                        |
| `ChildExecutionQueueRepository` | `PostgresChildExecutionQueueRepository` | an `AnyWorker` child is claimed by one pod (`FOR UPDATE SKIP LOCKED`)  |
| `FencedEffectRepository`        | `PostgresFencedEffectRepository`        | an effect's write fenced by the tree's lease, in one transaction       |
| `ExecutionAuditLogRepository`   | `PostgresExecutionAuditLogRepository`   | the audit log, read by `app.auditLogOf` on any pod                     |
| `CostLedgerRepository`          | `PostgresCostLedgerRepository`          | budgets count every pod's spend: a tenant's $10 day is $10 in all      |
| `ExecutionHistoryRepository`    | `PostgresExecutionHistoryRepository`    | `agboss executions export` on any pod lists every pod's executions     |
| `RateLimitRepository`           | `PostgresRateLimitRepository`           | `maxConcurrentCalls`, per-minute windows, a 429 pause, an open breaker |
| `MeshRequestRepository`         | `PostgresMeshRequestRepository`         | a mesh request retried against another pod runs once                   |
| `OutboundCallRepository`        | `PostgresOutboundCallRepository`        | a call's intent, reconciled by whichever pod runs the step next        |

Each store runs its contract's published suite against PostgreSQL (`storeConformance`, the
interleaving explorer included), the core's `faultSuite` runs on the full set, and two-process tests
prove it across real processes: a takeover, `AnyWorker` children, a pause resumed elsewhere, a
shared budget, a rate limit across pods, the history export, mesh deduplication and a payment
reconciled after its pod froze mid-charge. The semantics are the SQLite stores' — the same
contracts; each store's locking is in its doc comment, and a lease's expiry is decided by the
database's `clock_timestamp()`. The three fencing stores declare one backend, `"postgres"`. The
schema is migrated explicitly by versioned files: `agboss-postgres migrate` as a Kubernetes Job once
the old instances are stopped (**stop → migrate → deploy**, no rolling upgrade across a `stop-required` step —
[ADR-0044](ADR-0044-Expand-contract-online-store-migrations)), or the driver's `SchemaSetup.MigrateOnStart` for one
instance (it refuses to start over a live lease: `StoreError.LiveLeases`, which `@agboss/postgres` throws as `PostgresLiveLeasesError`). Installing, wiring, migrations,
connection limits and what the guarantees assume of the database: [Running-on-PostgreSQL](Running-on-PostgreSQL).

## The execution lease

One lease per execution tree, keyed by `(tenantId, rootExecutionId)` — the execution's tenant
(#261, `"default"` when it names none); the holder's `holderInstanceId` is its instance's
`ApplicationContext.instanceId`. Whoever moves the tree holds it: `app.execute` from its first step,
`app.resume` once it has recorded its decision. The holder:

- renews the lease in the background every 7.5 seconds (a quarter of its fixed length, `seconds(30)` —
  not a setting) and right before every checkpoint write;
- releases it when its pass ends — the tree paused, finished or failed. A paused or finished tree
  holds no lease;
- while a parent node waits for children on any instance, **yields** it — in the store, not by a
  release (#516, [below](#a-parent-waiting-for-remote-children-516)): still its own, renewed on;
- when a renewal answers `false` (the lease expired — the instance was frozen or cut off for 30
  seconds or longer —, whether another instance took it, `token + 1`, or not), stops: its work
  is aborted through its signal and its call rejects with `ExecutionLeaseLostError` (`execution.lease-lost`).
  That is not a failure of the execution: it reaches neither `.onError`, `onExecutionError` nor the execution
  record — the new holder owns the execution and continues it;
- fences itself locally (#335, #533): it trusts the lease until `sentAt + remaining − 1 s` of its
  last acquire or renewal the store confirmed — `remaining` the time the store said is left,
  `sentAt` the holder's monotonic time when it sent that request (the store counts from a later
  moment, so its lease never ends earlier). `trustedUntil` is that deadline shown on the wall
  clock. A lease store that errors **before** then is
  tried again at the next renewal, and a checkpoint write goes on. When `trustedUntil` comes with
  no confirmed renewal — the store unreachable for the whole lease — the holder stops at that
  moment, whether or not another instance took the lease yet: its signal aborts with
  `ExecutionLeaseLostError` (the message says the lease expired before its store confirmed a
  renewal and that the next take of the lease continues the execution, never that another instance
  does, #567; the class, `code` and fields are the same), an agent's tool loop starts no further model
  or tool call, a checkpoint write at or past it throws it, and the record stays `running` for
  [recovery](#recovery).

**The lease's boundary (#534).** A lease is live while `expiresAt > now`, and only then — for
every instance, **its holder included**. At `now >= expiresAt` it is over: another instance's
`acquire` takes it; the holder's `renew` and `yield` answer `false`, its `reclaim` nothing, its
`fence.renewNow()` loses the lease, and every fenced write and outbound-call write at its token is
refused (`ExecutionError.Fenced`) — even when no one took it yet. The holder takes the tree again
only by `acquire`, at a new epoch, recorded as a takeover from itself. Every check of a lease draws
the same line — `acquire`, the renewals, the fence of a write, `leaseStateOf` (#508) and the local
fence (`now >= trustedUntil`) — so no lease is kept by one part of the system and given up by
another, and at the very instant of expiry only the taker wins. A healthy holder never comes near
it: it renews every 7.5 s, a quarter of the lease, so each renewal reaches the store with 22.5 s left (21.5 s
of its own trust, #533), and one renewal its store does not answer still leaves 15 s (7.5 s after two). What reaches it is a stop-the-world
pause (a GC pause, a frozen VM) of 30 s or more: the holder hands the tree over at its next renewal
or write, and recovery continues it from its last checkpoint — one owner at a time, the effects of
its steps keyed and fenced, so none is lost and none runs twice. In tests one `clock.advance` of a
whole lease is such a pause; to let time pass for a live holder, advance in steps shorter than the
lease.

**Whose clock (#533).** Instances' wall clocks disagree — one runs seconds ahead, another a
little slow. None of them decides when a lease ends: **the store does, by its own time** — a
networked store (PostgreSQL) reads its database's clock inside each statement that takes, renews,
fences or closes a lease, so every instance agrees on the instant of expiry; in-memory and SQLite,
on one host, read its clock. The store answers how long the lease has left (`remaining`), and the
holder counts that down from the moment it sent the request, minus a safety margin of 1 s, on its
**monotonic** clock and on its own wall clock at once, the earlier ending it — never comparing its
wall clock with anyone's: an offset moves neither count, a step of its wall clock back is bounded by
the monotonic count, a step forward or a suspend of its host (which stops the monotonic clock) by the
wall count. A `remaining` that is not a finite number ≥ 0 counts as 0: the holder fails closed. An instance whose clock is
ahead by half a lease, a lease or ten leases can therefore not take a lease its holder still
trusts, and one behind takes an expired lease on time. What is left is drift — how much faster or
slower the holder's and the database's clocks run over one 30 s lease, together; the margin covers
up to 1 s of it (3.3 %; a healthy quartz clock drifts 0.005 %). Assumed: the database's clock is
slewed, never stepped (a step forward ends every lease early by its size), and a pause that stops
both of the holder's clocks while the database's runs on is outside the bound. Tests skew an instance with `testWith(App, { instances: [{},
{ clockSkew: ClockSkew.ahead(seconds(300)) }] })` (#831: one `TestInstanceOptions` per instance): its wall time, monotonic time and
sleeps run off the test's clock, while the stores keep the test's own (`lease-skew.test.ts`,
`lease-skew-charge.test.ts` prove one live holder, no send after the holder's fence and one charge
for ± lease/2, ± lease, ± 10 × lease and ± 1 % drift).

**Two resumes at once.** A resume has two phases: it first records its decision on its pause (the
pause goes `Pending → Resolved` atomically — a second resume of the same pause, a double click,
gets `PauseError.Closed`), then takes the tree's lease. While another call or instance holds it, the
resume waits; the holder continues with one `Command({ resume })` that maps LangGraph's interrupt
id of every answered pause of the tree, and before it lets the tree rest paused takes the decisions
resolved meanwhile (the drain), so the waiting call then returns the tree's current
`ExecutionOutput`, its decision taken. Two pauses of parallel branches answered at once on two
instances are both taken, each step once ([Pauses](Pauses#concurrent-answers)). If the holder's
lease expires while a call waits, the waiting call takes it and goes on.

**Documented limit.** The renewal before a checkpoint write and the write are two round trips to the
stores, not one atomic operation (`BaseCheckpointSaver` is taken as is, so ecosystem savers plug
in): the race window is one round trip.

## Fencing external writes (#471)

The lease fences the framework's own checkpoint writes. A step's write to another system is the
step's: a holder frozen past its lease (a GC pause, `SIGSTOP`, a VM migration) may wake and write
after the instance that took the tree over already did. Steps run **at least once**; a write is
**exactly once** only when the external system checks two things atomically — the step's
idempotency key and the lease's fencing token — and the framework gives both:

- `executionContext.step.idempotencyKey` — the same when a recovered step runs again;
- The fence — the lease the current step runs under (`ExecutionFence`, a type of `@agboss/core/stores`; `Idempotency` reads it, domain code has no `executionContext.fence`, #1317c):

| Member                         | What it is                                                                                                                                                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scopeKey`                     | `${encodeURIComponent(tenantId)}:${encodeURIComponent(leaseExecutionId)}` — one `:`, decodable, the same text as the ids for plain and UUID ids; the key of the high-water mark. A public format.                           |
| `tenantId`, `leaseExecutionId` | The lease's key: the root for the root, its `ChildPlacement.CurrentProcess` children and recursive levels; a `ChildPlacement.AnyWorker` child itself.                                                                       |
| `token`                        | The lease's `token`: 1, 2, … — a counter of **this one lease key**, rising with every take (a recovery, a resume, the reclaim after remote children); never a sequence across keys.                                         |
| `trustedUntil`                 | The `Clock` time up to which the store confirmed the lease (#335).                                                                                                                                                          |
| `assertHeld()`                 | Synchronous, no I/O: lost, or `clock.now() >= trustedUntil` → expires the lease here first, then throws `ExecutionLeaseLostError`.                                                                                          |
| `renewNow()`                   | A renewal in the store now: confirmed → the lease's after-renewal checks run (#360 — a cancel requested elsewhere is seen before an irreversible call); lost or any store error → the lease is aborted here and it rejects. |
| `fencedError(observedToken?)`  | The `ExecutionError.Fenced` a step throws when the external system refused it.                                                                                                                                              |

The external check, in one transaction with the idempotency key: `incoming >= highest` → accept and
set `highest = incoming`; `incoming < highest` → refuse. SQLite (`BEGIN IMMEDIATE`, run in one
synchronous turn) or PostgreSQL:

```sql
CREATE TABLE fence_marks (scope_key TEXT PRIMARY KEY, highest_token INTEGER NOT NULL);
CREATE TABLE release_artifacts (
  idempotency_key TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  token INTEGER NOT NULL,
  artifact TEXT NOT NULL
);

-- 1. raise the mark: no row back = a newer token was seen → ROLLBACK, refuse
INSERT INTO fence_marks (scope_key, highest_token) VALUES (:scope_key, :token)
ON CONFLICT (scope_key) DO UPDATE SET highest_token = excluded.highest_token
WHERE excluded.highest_token >= fence_marks.highest_token
RETURNING highest_token;

-- 2. write once by the step's key: 0 rows = a replay, already written
INSERT INTO release_artifacts (idempotency_key, scope_key, token, artifact)
VALUES (:idempotency_key, :scope_key, :token, :artifact)
ON CONFLICT (idempotency_key) DO NOTHING;
```

A refused write throws `ExecutionError.Fenced` (`execution.lease-lost.fenced`, `extends
ExecutionLeaseLostError`; `scopeKey`, `tenantId`, `leaseExecutionId`, `token`, `observedToken` —
built by `fence.fencedError(highest)` in the step or `fencedRefusalOf({ scopeKey, token,
observedToken })` in a repository that has only what it wrote). It is a **hand-over**, wherever it
is thrown and however it is wrapped (a `cause` chain, an `AggregateError`, a cycle): the runtime
looks for it first — in a visit, a launch's branch, a child's exit, an undo, an agent's tool call
(before `onToolEnd` and the spend tally) and a tool interceptor — aborts the holder's lease with it
and rethrows it as it is: no `.onError` (a catch-all `.onError(Error, …)` too), no undo, nothing
shown to the model, no failed record (it stays `running`), no `onExecutionError`; the moving call
rejects with the `ExecutionError.Fenced` itself, also when the lease's own expiry aborted the signal a
moment before. A business error still takes its `.onError`.

- **Key the mark by `fence.scopeKey`**, never by a shared business row. Parallel `AnyWorker`
  children hold independent leases: a recovered `child-1` writes with token 2 while a healthy
  `child-2` is still at 1 — a `highest_token` on one shared `releases` row would refuse the healthy
  child and send it through false recoveries. A shared aggregate needs its own locking.
- **Read `fence.token` right before the write**, after `fence.assertHeld()`; across a pause or the
  remote-children wait it rises.
- **An API that cannot check tokens** (a webhook): `await fence.renewNow()` and an
  `Idempotency-Key` header narrow the window, never close it.
- **Where there is no fence:** frames that run under no held lease — a reply interpreter (it runs in
  `app.resume`'s first phase), a budget's `maxSpend()` (read before the first pass), an eval judge,
  a tool exported over MCP or called through a test slice — and an ancestor's `parent.fence` /
  `root.fence` throw `ExecutionContextUnavailableError`. So does a fence kept past its step (a
  destructured `fence` in a stray promise): every member reads the current frame when it is used.

**Remote children and the lease (#471).** While a parent node waits for `AnyWorker` children it
yields the root's lease only when every waiting caller waits **and no other step of the tree
runs** — a sibling `CurrentProcess` branch running a step keeps the lease (before #471 it ran and
checkpointed with the lease released), and a step that starts while the lease is yielded takes it
back first, under a new token. A step that cannot take it back (another instance took the lease
over after it expired) is handed over.

### A parent waiting for remote children (#516)

A yielded lease is **not released**: it stays the holder's in `ExecutionLeaseRepository` and is
renewed every 7.5 s like a held one. What every instance sees of a tree whose parent waits for its
`AnyWorker` children:

| Who                                                       | What they get                                                                                                                                                                |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Another instance's recovery sweep                         | `acquire` is refused — the tree is live and owned; nothing is taken over, no `Takeover` row                                                                                  |
| `app.resume` of a pause in the tree, on any instance      | the decision is recorded, then the call waits for the lease; the holder takes the decision before the tree rests (the drain), and the call returns the tree's current output |
| `app.cancel` on any instance                              | a cancel request; the holder reads it after its next renewal — renewals go on while it waits — and stops                                                                     |
| The holder itself, when the children end or a step starts | `reclaim`: the lease again at `token + 1` (a `Reclaimed` row of the [audit log](#the-audit-log-501)); `fence.token` rises                                                    |

If the holder **dies** while it waits, its renewals stop and the lease expires 30 s later; the next
sweep takes it over (`takenOverFrom` names the dead holder), re-enters the parent's node, finds
its children's queue rows and waits for them — they go on where they run, each once — and the
tree ends once. A holder that only froze (a GC pause, `SIGSTOP`) and wakes after that finds the
lease over — taken, or only expired (#534): its `reclaim` fails and its call rejects with
`ExecutionLeaseLostError` ("is over — it expired while it waited for remote children, or another
instance took it", #551) — a hand-over, as for any lost lease.

Before #516 the yield was a release plus a mark in the holder's process memory, so only that
process knew the tree was live: another instance's sweep with a free step slot took the waiting
root over, and the caller of an execution that succeeded got `ExecutionLeaseLostError` or "child
execution … is no longer queued".

## The fenced effect (#500)

The check above is the same in every application that writes business rows: a mark per scope, the
idempotency key, and their order — **a stale token is refused before the key is read**, so a zombie
never receives the new holder's result. For rows in the store's own database the framework makes it
one call, and the application defines no fencing or idempotency table. A component injects the
application's **`Idempotency`** (#890, #1317: a core service, `deps: [Idempotency]`,
over the listed store — never a store's class, so moving from SQLite to PostgreSQL changes
`@Application({ providers })` only) and calls `runOnce({ name, ttl, execute })`; the execution is read from the step the call is
made in, and `execute` names the listed store's transaction type:

```ts no-check: a fragment of a step; the full action is in README → Several instances
const { status, result } = await this.idempotency.runOnce({
  name: "charge",
  ttl: hours(24),
  execute: (database: DatabaseSync) => this.paymentLedger.recordCharge(database, order), // synchronous on SQLite
});
```

`FencedEffectRepository` is infrastructure, like the lease store: the built-in
`InMemoryFencedEffectRepository` (`InMemoryFencedEffectTransaction.onCommit(write)`, from
`@agboss/core/stores`), or
`SqliteFencedEffectRepository` (`execute` gets the connection's `DatabaseSync`), listed in
`@Application({ providers })`. In **one transaction**, in this order:

| Step         | What happens                                                                                                                                                                                                                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. the lease | The lease row of `(tenantId, leaseExecutionId)` in the **same database**: its `token` is not `key.token`, it was released, or it expired → `ExecutionError.Fenced({ scopeKey, token, observedToken: <its epoch> })`, nothing written. This refuses a zombie even when it reaches the write before the new holder. |
| 2. the mark  | `token < highest` for `scopeKey` → `ExecutionError.Fenced(observedToken: highest)`, before any key lookup; else `highest = max(highest, token)`.                                                                                                                                                                  |
| 3. the key   | `(scopeKey, idempotencyKey, name)` found → `IdempotencyRunStatus.Replayed`, its stored result and the token it was written under; `execute` is not called.                                                                                                                                                        |
| 4. the write | `execute(transaction)`, its result stored as JSON with its token and the `Clock`'s time → `Ran`.                                                                                                                                                                                                                  |

- **A throwing `execute`** rolls back everything — its rows, the mark, the key — and its error is
  rethrown as it is; the next call runs it again.
- **`execute` may run more than once within one call** (#730): a store may abort an attempt and run
  it again — MongoDB's driver does on a `TransientTransactionError` (a write conflict, a step-down),
  for up to 120 s ([MongoDB](MongoDB)). Only the last attempt's writes through the transaction are
  kept, so `execute` writes **only** through `transaction` and does nothing else: no call to another
  system (that is [`Idempotency.sendOnce`](#calls-that-leave-the-system-505)), nothing sent, logged or
  counted outside it. On SQLite, in memory and on PostgreSQL it runs once per call.
- **A long `execute` can cost the tree its lease** (#1334). A fenced write holds its tree's lease rows
  locked for its whole transaction, and the root's lease renewal waits for them. Each background
  renewal is bounded at 5 s as an ordinary error, never a hand-over, and the holder survives two
  failed ticks in a row ([a store call that never answers](#a-store-call-that-never-answers-928)); a
  `execute`, the root's or any child's, that blocks the renewals for about three ticks (7.5 s each:
  roughly 20 s or more) costs the tree its lease: the holder stops at its fence and the tree is
  recovered after the lease lapses. Safety holds, every fence stands; the cost is liveness. Only
  `fence.renewNow()` and the root's own leased writes that wait on the row hand over, at
  `postgresCommandTimeoutMs` on PostgreSQL ([Running on PostgreSQL](Running-on-PostgreSQL#a-long-fenced-work-can-cost-the-tree-its-lease-1334)),
  at the lease's trust on MongoDB ([MongoDB](MongoDB#a-long-fenced-work-can-cost-the-tree-its-lease-1334)). Do the slow part of a step outside the
  work.
- **Concurrent calls** on one full key of one store instance share the first's outcome (`Joined`,
  its result or its error) — a map of the calls in flight, never component state. Across instances
  the transaction serializes them (`BEGIN IMMEDIATE` on SQLite), so the second gets `Replayed`.
- **`execute` is asynchronous on every store and is handed no transaction** (#1317c): a repository writes
  through its connection's `requireTransaction()` — a guarded handle that dies when the attempt ends or
  times out (a late statement writes nothing), and is poisoned by the first statement that throws
  (`IdempotencyError.TransactionPoisoned`: every further statement is refused and the transaction rolls
  back, never commits half-written). On SQLite the file has one synchronous connection shared by every
  repository, so the `runOnce` transaction is held behind a mutex: every other operation of every
  SQLite repository waits for it and never runs inside it — except a lease renewal, served ahead, so a
  long `runOnce` can never lose its own lease. The hold is capped at 15 s
  (`IdempotencyError.HoldTooLong`, rolled back); a `connection.transaction()` inside is
  `IdempotencyError.NestedTransaction`. The in-memory store has no transaction (one effect per scope at
  a time, the lease and the mark checked again before the result is stored).
- **The key** is made from the step the call is made in — the fence's `scopeKey`, `tenantId`,
  `leaseExecutionId`, `token` and the step's `idempotencyKey` —, never by the component; several effects of one step differ by
  `name` (1–100 of `[A-Za-z0-9._-]`, else `IdempotencyError.InvalidName`). Where no lease is held the call is refused, as `fence` is.
- **The result** is `JsonValue<T>` (an interface or a DTO class is fine; a function, `undefined`
  or a `Date` does not compile), at most the call's `maxResultSize`
  (default `kilobytes(64)`) — else `IdempotencyError.ResultTooLarge`
  (`idempotency.result-too-large`), rolled back, an ordinary failure that `.onError` takes. Store a
  receipt, not a document.
- **Retention and bounds:** `ttl` is required (`hours(24)`, or `Ttl.Forever`; above the lease's 30 s, else the call
  rejects with `ConfigError.Option`): results and marks are removed by the recovery sweep once older than it — never
  when a tree ends, so a late zombie is still refused. `timeout` (default `seconds(15)`, below the lease's 30 s) bounds
  `execute`: a stalled one is rolled back before its lease can expire. A bad option rejects, it never throws synchronously.
- **One transactional backend (#526):** the store checks the lease in its own transaction, so it
  and the application's lease store are on one backend — each declares it in `static store:
StoreDescriptor = { backend, leaseCheck? }` (#825; `"in-memory"`, `"sqlite"`; `"postgres"`, or `"postgres:billing"` for a second database of one
  kind). A listed store of another backend than the lease store's fails assembly with
  `[application.store-backend-mismatch]`, naming both classes and both backends and a lease store on
  its backend to list instead (#539); one that declares none (it or its lease store) fails
  `[application.store-backend-undeclared]`; two listed stores of one fencing contract, or two lease
  stores, fail `[di.ambiguous-implementation]` at assembly (#539). The explicit opt-out
  `leaseCheck: LeaseCheck.WithoutDoubleChargeProtection` in it names what it gives up — the lease
  is read outside the write's transaction, so a holder whose lease was taken over can still write —
  and is not checked; it passes no fencing case of `storeConformance` and must never back payments
  ([Your own store](Your-own-store#an-opted-out-store-and-storeconformance-543), #543); it must give a `leaseCheckReason` (without one assembly fails `[application.lease-check-not-atomic]`); the start warns it (an error under
  `language: { warnings: error }`). Rate limits, the child queue and the [audit log](#the-audit-log-501) are
  on any backend: a Redis layout keeps its leases, rate limits and queue in Redis, and a fenced
  write there only on Redis too. Nothing listed → the in-memory store, which needs the in-memory
  leases: beside a SQLite lease store it fails at its first call (`IdempotencyError.StoreMismatch`),
  not at assembly — an application that never uses an effect is not refused. A unit runner holds its
  lease in the lease store of the store's backend: its own, a listed one, or the core's SQLite one.
- **The connection is not listed (#526):** a component that injects `Idempotency` reaches `SqliteConnection` (`PostgresConnection`) through the store — the
  workflow's graph check takes an unlisted class under an infrastructure implementation as its own
  registration, as the container creates it, once for the instance.
- **Typed transaction:** inject `Idempotency` (`deps: [Idempotency]`) — never
  the listed store's own class — and name the transaction in `execute`'s parameter
  (`(database: DatabaseSync) => …`, `runOnce<TResult, TFingerprint, TTransaction>`): the store is infrastructure,
  `Idempotency` hands `execute` the listed store's transaction; an `execute` that writes no rows of its
  own ignores it.
- **What it does not do:** exactly-once for systems outside that database (HTTP APIs, email,
  webhooks) or across databases; a fenced or lease-lost step is the same hand-over as above. Stored
  results are not logged; what reaches a record or a trace is the step's output, masked as always.

A store of another database (PostgreSQL, #482) extends the contract, declares its backend in `static store`,
implements `runInTransaction` (the four steps), `deleteExpired` (the rows whose `expires_at` has come, the number removed) and `ping`, keeps the key's rules (the call's largest result is `key.maxResultSize`) with the core's own helpers of `@agboss/core/stores`
(#526, #890: `assertEffectName`, `assertBusinessKey` and `fingerprintErrorOf` at its entry — the base class's `runOnce` checks them first —, `replayedFromOf` on a stored row, `storedKeyFactsOf`,
`effectKeyIdentityOf`, `pendingOutboundCallOf`), and proves itself with `fencedEffectContract` of `@agboss/core/testing/contracts` — the
cases the in-memory and SQLite stores run ([ADR-0026](ADR-0026-Fenced-effects-check-the-lease-in-the-same-transaction)).

## Calls that leave the system (#505)

`runOnce` covers rows of the store's own database. A call to **another system** — a payment
API, an e-mail, a webhook — cannot share that transaction: a step that sent a charge and died before
the answer leaves nobody knowing whether the charge happened. `Idempotency.sendOnce` records an **intent**
before the call and settles it after, so a step run again never sends blindly:

```ts no-check: a fragment of an action; the whole one is tests/app/fixtures/outbound-call.workflow.ts
const outcome = await this.idempotency.sendOnce({
  name: "charge",
  target: "payments", // what it goes to, for operators
  operation: "charge", // `name` when left out
  request: { orderId: order.id, amountUsd: order.amountUsd }, // JSON; send gets it as it is
  timeout: seconds(15), // required: the bound of one attempt; call.signal aborts at it
  ttl: hours(48), // required: how long the call's rows are kept
  send: (call) =>
    this.paymentClient.charge(call.request, {
      idempotencyKey: call.idempotencyKey,
      signal: call.signal,
    }),
  // #657: only an error that proves nothing was charged is a failure; any other one is recovered
  isDefiniteFailure: (error) => error instanceof PaymentDeclinedError,
  // #795, required: the lookup reads the provider's own payments, so its notExecuted() holds at any age
  recovery: OutboundRecovery.permanentLookup(async (lookup) => {
    // asked only for an intent left pending: look the call up by its key, never by the request
    const found = await this.paymentClient.findByIdempotencyKey(lookup.idempotencyKey);
    if (found === undefined) return Reconciliation.notExecuted();
    return found.status === "settled"
      ? Reconciliation.completed(found.receipt)
      : Reconciliation.unknown(`charge ${found.status}`);
  }),
});
// outcome.status: OutboundCallSendStatus.Sent | Replayed | Reconciled | Joined
```

`Idempotency` is a core service (`deps: [Idempotency]`, nothing to list); the
intents live in `OutboundCallRepository`, infrastructure like the lease store — the built-in
`InMemoryOutboundCallRepository`, or a store of the application's database listed in
`@Application({ providers })`. One key is one intent (the step's key and the call's `name`, or its business `key`);
the key sent with the call is the step's `idempotencyKey` and the name (`call.idempotencyKey`), the
same on every attempt, replay and holder.

| The intent found                            | What happens                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| none                                        | recorded `Pending` (fenced), the lease renewed (`fence.renewNow()`), then `send(call)` under the step's signal; its answer marks it `Completed` (fenced) — `Sent`                                                                                                                                                                                                 |
| `Completed`                                 | its stored result, nothing sent — `Replayed`                                                                                                                                                                                                                                                                                                                      |
| (this instance is making the same call now) | its outcome shared, nothing sent — `Joined`                                                                                                                                                                                                                                                                                                                       |
| `Pending`                                   | the `recovery`: `Reconciliation.completed(result)` → `Completed`, `Reconciled`, nothing sent; `Reconciliation.notExecuted()` → sent once more, the same key, attempt + 1 — a `permanentLookup`'s at any age, a `lookupWithin`'s and a `replayWithin`'s only inside their window (#658, #795); `Reconciliation.unknown(reason)` → `OutboundCallError.Unreconciled` |
| `Failed`                                    | the other system definitely did not carry it out (`isDefiniteFailure`, #657): sent again with the same key, attempt + 1                                                                                                                                                                                                                                           |

- **Fenced like an idempotent write:** every read and write of an intent checks the key's lease and the
  scope's high-water mark first, in one transaction — a zombie can neither record an intent nor send
  (`ExecutionError.Fenced`, a hand-over). A completion refused after the send (the lease was lost
  meanwhile) is a hand-over too: the new holder finds the intent pending and recovers it.
- **One sender per attempt:** every attempt has an **owner** — `attemptOwner`, a random id the
  caller mints when it claims the attempt (records the intent, or moves it on). A new attempt
  (after `notExecuted()` or a failure) is a compare-and-set — `markPending(key, expected, claim)` moves
  the intent only while its status, attempt and attempt owner are as the caller read them, in the
  fenced transaction with the caller's lease check. It takes the
  attempt's own request with it (#1910), unless an earlier attempt may have arrived. A caller that loses it sends nothing and reads
  the intent again: completed → the winner's result (`Replayed`), pending → the winner is sending
  (`OutboundCallError.InFlight`, `outbound-call.in-flight`), at most three
  reads, then in flight. An attempt ends only for its owner: `markCompleted` / `markFailed` take the
  attempt owner and change nothing once a newer attempt owns the intent. The owner is live in this
  instance from before the intent is recorded or claimed, and nothing is sent once the step aborted
  (checked after the lease's renewal). A call this instance is making now — two tool calls or two branches with
  one key — is **joined**, never recovered or resent: the second gets the first's outcome
  (`OutboundCallSendStatus.Joined`) or its error. Two instances recording one key at the same
  moment: the second is in flight, nothing sent.
- **Unknown is an error, never a guess:** `OutboundCallError.Unreconciled` (`outbound-call.unreconciled`,
  `call`, `target`, `operation`, `idempotencyKey`, `reason` — a code, #890:
  `reconcile.unknown`, `reconcile.threw`, `reconcile.no-verdict`, `key-retention.passed`, `earlier-attempt.unknown`,
  `attempt.unknown` (the step ended before the call's end was recorded) — and
  `detail`, what was said, masked) — also when the lookup throws (its error the `cause`) or gives
  no verdict. Nothing is sent; the intent stays `Pending`.
- **An unknown outcome holds the execution (#1843):** another way on could pay a second time, so none is taken. The
  execution is [held](Held-executions) as `effect-outcome-unknown`: no `.onError` for a wider error, no retry, no undo, and a
  component that catches the error and goes on is held all the same. `app.listHeld` names the call (`callId`). Once it is
  settled (`app.settleOutboundCall`), answered late or reconciled by another execution, the hold ends by itself and the
  step reads how its call ended; nothing is sent for it. The workflow decides itself only where it says so: with
  `onUnknown: "fail"` on the call, or with `.onError(OutboundCallError.Unreconciled, …)`, which names exactly this error —
  agboss-examples' `11-safe-payments` ends its capture workflow at an operator's finish that way
  (`tests/operator-path.test.ts`). A lost lease and a cancel of the execution hold nothing: the next holder of the
  tree finds the intent pending and asks the `recovery`.
- **A send that fails, for certain or not (#657).** An error `send` throws is a failure only when
  the call says so: `isDefiniteFailure(error)` returns `true` — the other system answered that it
  did not carry the call out (a validation error, a decline). Then the intent is `Failed` with the
  error's name, code and message, and the next call sends it again under the same key, with no
  recovery. After an earlier attempt of unknown outcome that was only sent again because the other
  system replays the key (`replayWithin`, `lookupWithin`), it says nothing of that one: the intent stays
  `Pending`, and the step gets `OutboundCallError.Unreconciled` (`earlier-attempt.unknown`, the failure
  its `cause`). **Any other error is of unknown outcome** — no predicate, an answer other than
  `true`, a predicate that throws (a warning `outbound-call.classifier-threw`): a 5xx after the
  other system acted, a reset connection, the SDK's own timeout. The intent stays `Pending` (told
  `Ambiguous`, a warning `outbound-call.outcome-unknown` naming the error's code, never its text),
  and the next call runs the `recovery` before anything is sent again, exactly as after a crash.
  The error is rethrown either way, and an unknown outcome holds the execution once the step ends; a call this instance joined meanwhile gets the same error. A
  send aborted by the step's signal (a lost lease, a cancel, a timeout) records nothing too. Under a
  business key, the pending intent of an execution that still holds its lease is in flight for
  another one (`OutboundCallError.InFlight`, nothing sent) until that lease ends.

  | Error                                                                                  | `isDefiniteFailure`      | The intent | The next call                                |
  | -------------------------------------------------------------------------------------- | ------------------------ | ---------- | -------------------------------------------- |
  | a decline, a validation error the other system answered                                | `true`                   | `Failed`   | sends it again, the same key                 |
  | the same, of a resend within a replay window, the attempt before it of unknown outcome | `true`                   | `Pending`  | the `recovery`                               |
  | a 5xx, a bare 401 or 403, a reset connection, an SDK timeout, anything not classified  | not `true` (the default) | `Pending`  | the `recovery`, then only on `notExecuted()` |
  | the step's signal aborted it                                                           | not asked                | `Pending`  | the `recovery`                               |

- **The key's age (#658).** The lookup is told when the pending attempt started
  (`lookup.attemptStartedAt`, a `Date`) and how old its key is (`lookup.keyAge`, ms from the start
  of the call's first attempt — before the key could reach the other system — to now). Both are
  the **store's** time: the record's `attemptStartedAt` and `firstAttemptStartedAt`, written by
  `saveIfAbsent` and `markPending`, and `readAt`, stamped by every `findByKey` (never stored) — on
  PostgreSQL the database's own clock, read by the fence after it locked the lease row, so every
  instance and every holder after a takeover sees the same times, whatever its own clock says. The
  age adds what passed since the read on the instance's monotonic clock, from before the read, so it
  is never less than the other system's age of the key (up to the store's millisecond and the drift
  bound A4). An intent recorded before 0.1.1 has neither: both `undefined`.
- **How far a resend is trusted — `recovery`, required (#658, #795).** Every `sendOnce` says it; a
  forgotten line is a compile error, never a resend of an expired key. A `recovery` is built only by
  `OutboundRecovery` (a look-alike object is refused), a lookup's answer only by `Reconciliation`:
  - `OutboundRecovery.permanentLookup(lookup => …)` — the lookup reads a record the other system keeps
    for good (its payments, a list of refunds, a search that does not lag), so its `Reconciliation.notExecuted()` proves
    the call never arrived: sent again at any age.
  - `OutboundRecovery.lookupWithin(hours(24), lookup => …)` — the lookup decides, but its `notExecuted()`
    is trusted only while the other system keeps the key (the window).
  - `OutboundRecovery.replayWithin(hours(24))` — nothing is looked up: a resend relies on the
    other system **replaying the key**: a gateway with no lookup (Adyen), a search that lags
    (Stripe; named only to identify their APIs, not affiliated with or endorsed by them:
    [the notice](Payments#the-notice)). The window is how long that system keeps a key, its
    documented minimum. The call is then sent again only while `keyAge + timeout` (how long the resend may take to
    arrive, A6) is below it, measured
    again after a lookup answers; past it, or with the age unknown, nothing is sent:
    `OutboundCallError.Unreconciled` naming the age and the window, the intent `Pending` for an
    operator (`app.pendingOutboundCallsOf`). The framework never resends such a call by itself.

  An unusable `recovery` (not built by `OutboundRecovery`), a window not above the call's `timeout`, or a `ttl`
  below the window: `OutboundCallError.InvalidRecovery`
  (`outbound-call.invalid-recovery`) — the call rejects before anything is recorded or sent; so does a bad
  `ttl` or `timeout` (`ConfigError.Option`). A `Failed` intent is
  sent again at any age (it moved no money).

- **Masked when written.** Everything an intent stores — its request, its result, its failure's text
  — is masked by the **calling frame's** mask (the application's and that workflow's PII policies,
  also in a `ChildPlacement.AnyWorker` child) before it is written, so every read shows what is
  stored as it is: `app.outboundCallsOf`, `app.pendingOutboundCallsOf`, a kept record, an export.
  `send` and the step get the real values in memory; a **replay** gives the result as stored —
  masked — so a result should carry receipts and ids, not personal data. A lookup gets the
  **stored, masked** request (`lookup.storedRequest`) and the key: look the call up by
  `lookup.idempotencyKey`, which is not personal data. A step with no mask while the application
  lists PII policies is refused before anything is stored (`OutboundCallError.Unmasked`,
  `outbound-call.unmasked`); a failure's text is stored `[redacted]` there.
- **Sealed at rest** (#1763). A policy masks by pattern; a DTO's `sensitive` field — an A2A peer's contract's among them — may
  hold what no pattern finds. With `@DatabaseStorage({ piiSecret })` the stored `request`, `result` and `failure.message` are sealed whole
  (AES-256-GCM, bound to the call's tenant, tree, name and idempotency key; the text columns stay as they are, no migration). The framework
  opens them for a replay and a `reconcile`; a kept record, `app.outboundCallsOf` and `app.pendingOutboundCallsOf` show
  as a placeholder every field named like a `sensitive` one of the workflow's DTOs, its tools', its contexts' or its peers' —
  by name, at any depth, also in a request that is no DTO's value and in a text that is JSON — then mask by the workflow's
  policies. A text that is not JSON as a whole and names such a field is hidden whole
  (`<hidden: it may hold a sensitive field>`), as is one longer than 1 MiB, one of more than eight JSON texts one inside the
  other, one more than 200 objects and lists deep, and one that is no JSON and writes letters as escapes (`\u0063`, `\x63`) or escapes an escape.
  A name is found as whole words in every spelling (`cardNumber`, `card_number`, `CARD-NUMBER`, "card number"), as a key and in a sentence, with or
  without a sign before the value, never inside another word; a name of several words or of six letters and more also with an ending when `:` or
  `=` follows (`cardNumbers=`). A `sensitive` field named `id`, `name` or `text` still hides ordinary sentences with that word, so
  give such a field a telling name (`cardNumber`). A value that the execution itself holds in such a field is hidden in every other text of
  its record too, where nothing names it — `refused 4111…` reads `refused <card-number>` — from three characters on, up to seven as a whole
  word only. A value the execution does not hold under such a name, and a text encoded twice (percent signs, octal, quoted-printable), are
  the work of the PII policies: declare one for the kinds you expect. The text of a
  failed call's error may quote the request: when that holds such a field, or the A2A agent's contract declares one, it is
  shown as `<hidden: it may quote a sensitive field>`, its `name` and `code` as they are. A stored call that
  cannot be read is never sent again or replayed — one that neither `piiSecret` nor `previousPiiSecret` opens, one that is not
  sealed although there is a `piiSecret`, one whose row or result is damaged: its execution is **held** (`isHeld`, `holdReason: "checkpoint-unreadable"`,
  [ADR-0040](ADR-0040-A-tree-that-cannot-be-continued-is-held-not-failed)). `CheckpointUnsealError` is no failure to handle:
  no `.onError`, tool answer, undo, join or parent takes it, and a component that catches it can make no other
  `Idempotency` call and ends held all the same. Restore the key or the row, then `app.liftHold`: the stored answer is replayed; or end it with `app.stop`. Calls made before the
  application had a `piiSecret` are in clear and hold an execution that meets them: let them pass their `ttl`, or remove their rows, before you add the secret. An
  operator's reads show such a call with `unreadable: true`, its texts replaced, the other calls as they are.
- **Limits:** the call's `maxPayloadSize` (default `kilobytes(64)`), `timeout` (required, at most 24 hours: one attempt, from its start) and `ttl` (required) — a stored request or
  result above `maxPayloadSize` is `OutboundCallError.PayloadTooLarge`
  (`outbound-call.payload-too-large`): a request is neither recorded nor sent; a result leaves the
  intent pending, so the next attempt recovers it. `Completed` and `Failed` intents are removed by
  the recovery sweep once they ended longer ago than their `ttl` (above the
  lease's 30 s); a `Pending` one never is.
- **For operators:** `app.outboundCallsOf({ tenantId, rootExecutionId })` (every call of a tree, in
  the order recorded) and `app.pendingOutboundCallsOf({ tenantId, limit?, after? })` (what waits for recovery, a page at a time — #825: `{ calls, next? }`, default 100, at most 1000; a call pending for the whole read listed exactly once) —
  `OutboundCallRecord`: the step, the workflow, `target`, `operation`, `idempotencyKey`, `status`,
  `attempt`, `request`, `result?`, `failure?`, `token`, `recordedAt`, `endedAt?`,
  `attemptStartedAt?`, `firstAttemptStartedAt?` (#658, the store's time).
- **Settling a call by hand (#1843):** nothing ends a call whose outcome nobody can tell, so an
  operator does, after they looked it up in the other system:
  `app.settleOutboundCall({ tenantId, id, outcome, result?, actor, reason })`, or
  `agboss executions settle-outbound <id>`. `id` is the call's `idempotencyKey`, as
  `app.pendingOutboundCallsOf` and the error show it. The other system is never asked, nothing is
  sent and an ended execution is not started again; one that is held for the call goes on once no call of it is left
  unknown.

  | `outcome`        | The intent                                       | The step that made it, when it runs again                                                        |
  | ---------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
  | `"executed"`     | `Completed` with `result`, masked, at most 64 KB | gets `result` as a replay; with none given, `OutboundCallError.ResultNotStored`                  |
  | `"not-executed"` | `Failed` with `outbound-call.not-executed`       | `OutboundCallError.NotExecuted`; another step or execution under its business key makes the call |
  - Only a `Pending` call whose attempt can no longer be answered (its `timeout` has passed; until then
    `OutboundCallError.InFlight`), and one winner: a reconciliation, a new attempt or another operator
    that was first leaves `OutboundCallError.NotPending` and changes nothing. No such call of this
    tenant, or an erased one: `OutboundCallError.NotFound`. An operator whose answer was lost may say the same again
    (the same actor, outcome, reason and result): it gives the call as it is kept.
  - The call keeps who settled it, when and why (`settlement`; `reason` masked by the calling workflow's
    policies). The audit log gets an `OutboundCallSettled` row with the outcome and a tenant's pseudonym of
    the actor, never the reason or the result; the same word said again writes the row again with the same
    `occurredAt`, so count settlements by call and attempt, not by rows. An erasure takes the actor and the reason; an anonymisation
    of the actor reaches the call.
  - A call without an undo that a cancelled execution leaves of unknown outcome gets an `OutboundCallLeft` row in the audit log
    and a warning in the log; it stays pending, and is settled like any other. [What a cancel does with one that has an
    undo](Held-executions).
  - **An answer that comes after it is never lost**, whether an attempt's own or what a reconciliation learned meanwhile. The other system says that it was carried out: its
    answer takes the operator's word's place, their settlement kept beside it. It says that it was not:
    the operator's word stays. Both are told (`AnsweredAfterSettlement`) and logged as
    `outbound-call.answered-after-settlement`, an error when the two contradict each other.
  - **Said before anybody asks:** a call that has waited longer than
    `@Application({ pendingCallWarningAfter })` (default `hours(24)`, from its last attempt) is a warning
    `outbound-call.unsettled` of each instance that sweeps, again when there are more and once more after the
    same time; `agboss.cluster.outbound_calls.pending` and `….oldest_pending.age` are its [metrics](Metrics).

- **What exactly-once means here:** the framework never sends twice without a definite failure
  (`isDefiniteFailure`) or a `Reconciliation.notExecuted()` — a `permanentLookup`'s, or a `lookupWithin`'s and a `replayWithin`'s inside
  their window;
  whether the other system charged twice depends on those answers being true — idempotency keys and
  a lookup that does not lag or expire. An operator's `"not-executed"` is such an answer too: when it is
  wrong, a new execution charges again.
- **Testing:** `testWith` runs the in-memory store; a crash before the answer is a `send` that waits
  on a gate, `leases.freeze(apps[0])` and `clock.advance` past the lease, then the other instance's
  recovery (`instances: 2`). Unit runners (`testUnit`) run `Idempotency` on the
  runner's held lease; a second run of one runner is the same step run again.

- **On SQLite:** `SqliteOutboundCallRepository`, created by the `SqliteDriver` of the application's `@DatabaseStorage` with its lease store — its
  intents in `outbound_calls` of the application's file, every fenced method one `BEGIN IMMEDIATE`
  transaction with the lease check and the scope's mark (the idempotent write's `fenced_effect_marks`:
  one mark per scope for both). One storage has one backend, so its stores cannot mismatch; a store of your own beside another
  backend's leases fails assembly with `[application.store-backend-mismatch]` (#526), and the
  in-memory default beside SQLite leases fails its first call (`IdempotencyError.StoreMismatch`).
- **Told:** every move of a call is an `OutboundCall` row of the [audit log](#the-audit-log-501) and
  an [`onOutboundCall`](Observability#outbound-calls-505), and a kept execution carries its tree's
  intents as `ExecutionHistoryRecord.outboundCalls` ([Execution history](Execution-history)).

A store of another database implements `OutboundCallRepository` (fenced `findByKey` — the record
with `readAt`, the store's time of the read —, `saveIfAbsent` — `attemptStartedAt` and
`firstAttemptStartedAt` at the store's time —, `markPending` — the next `attemptStartedAt` at the
store's time, the first kept, and the claim's `timeout` and `ttl` (left out: the ones before); a compare-and-set, `UPDATE … WHERE status = ? AND attempt = ? AND
attempt_owner = ?` with one row changed —, `markCompleted` and `markFailed` — each a compare-and-set
on the attempt owner, repeating the state it read in its `WHERE` and requiring one row changed —;
the two listings — #825: `findAllByTenantIdAndStatus({ tenantId, status, limit, after? })` paged
on an immutable order of its own (`{ calls, next? }`, a call in the status for the whole read listed
exactly once); `leaseStateOf` — which closes an expired lease in the same atomic step, so a late
renewal and the check never both win —;
`deleteExpired`; `ping`; `static store`) and proves itself with
`outboundCallContract` of `@agboss/core/testing/contracts`
([ADR-0027](ADR-0027-An-intent-before-every-outbound-call)).

## Business idempotency keys (#508)

A `runOnce` or a `sendOnce` is keyed by its step by default: a second step that charges the
same order — the model calling the charge tool twice, a second request on another thread — is a
charge of its own. A **business key** keys it by what it is about instead:

<!-- snippet-context
import {
  Action,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
} from "@agboss/core";
import { Integer, Text } from "@agboss/core/dto";
import { hours, seconds } from "@agboss/core/units";
declare const paymentClient: {
  charge(request: { orderId: string; amountUsd: number }, idempotencyKey: string): Promise<{ chargeId: string }>;
};
export class ChargeDto {
  @Text({ prompt: "the order" })
  orderId!: string;
  @Integer({ prompt: "the amount in dollars" })
  amountUsd!: number;
}
-->

```ts
@Action({
  timeout: seconds(30),
  name: "charge-order-action",
  description: "Charges an order once, whoever asks",
  effect: "at-least-once", reason: "the payment gateway deduplicates on the step's idempotency key, so a repeat is one charge",
  input: { order: ChargeDto },
  output: ChargeDto,
  deps: [Idempotency],
})
export class ChargeOrderAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly order: ChargeDto }): Promise<ChargeDto> {
    const { orderId, amountUsd } = input.order;
    await this.idempotency.sendOnce({
      name: "charge",
      key: `order:${orderId}`,
      target: "payments",
      operation: "charge",
      request: { orderId, amountUsd }, // its fingerprint: another amount under order:42 is a conflict
      timeout: seconds(15),
      ttl: hours(48),
      send: (call) => paymentClient.charge(call.request, call.idempotencyKey),
      // never asked for a call that is not pending: with no lookup, a person decides
      recovery: OutboundRecovery.permanentLookup<{ chargeId: string }>(() => Reconciliation.unknown("no lookup")),
    });
    return { orderId, amountUsd };
  }
}
```

- **One row per tenant, name and business key**, whatever step, execution or thread writes it.
  Fencing is unchanged: the caller's own lease and scope mark are checked first, so a zombie is
  refused before any lookup — even where the business key already has a result.
- **The key:** `runOnce({ name, key, fingerprint, ttl, execute })` or `sendOnce({ name, key, … })` — #825: a keyed
  `runOnce` says what it does, `fingerprint` or `withoutFingerprint: true` (on purpose:
  work the business key fixes by itself, an event applied by its id); a `sendOnce` under a `key` needs
  neither, its request is the fingerprint. A keyed `runOnce`
  with neither does not compile, and a JavaScript caller's or a cast's call is refused before any
  transaction, `IdempotencyError.FingerprintRequired` (`idempotency.fingerprint-required`): before #825 two
  effects with one business key and other work — a charge and a refund of `order:42` — replayed
  each other silently. Without a `key` the effect is one per step and `name`. The key is made by the framework from the step; a store's key is marked, so a literal or a spread copy does not compile and one the framework did not make is refused at run time. A
  business key — and a thread id, and the tenant id beside both (#552) — is a **key's text** (#538,
  `KeyTextRule`), because two texts that look the same must never be two keys, and so two charges:
  - 1–200 UTF-16 code units (`length`);
  - no lone surrogate, half of a UTF-16 pair: SQLite and PostgreSQL would store U+FFFD, two keys in
    one row (`lone-surrogate`);
  - no control character, C0 (U+0000–U+001F), U+007F or C1 (U+0080–U+009F) (`control-character`);
  - no format character, Unicode `Cf` — zero-width space and joiners (so emoji joined by U+200D
    too), bidi controls (U+200E–U+200F, U+202A–U+202E, U+2066–U+2069), U+FEFF, the soft hyphen,
    tag characters (`format-character`);
  - no space but U+0020, and that one single and inside (#547): no other Unicode space separator
    (`Zs`: U+00A0, U+1680, U+2000–U+200A, U+202F, U+205F, U+3000) and no line or paragraph
    separator (U+2028, U+2029) — `space-separator` —, no U+0020 at the start or the end and never
    two in a row — `spacing` (upstream systems differ in whether they trim and collapse spaces);
  - no code point Unicode says renders as nothing (#556, `Default_Ignorable_Code_Point`, whatever
    its category) — the combining grapheme joiner U+034F, the Hangul fillers (U+115F, U+1160,
    U+3164, U+FFA0), the Khmer U+17B4 / U+17B5 and Mongolian free variation selectors, every
    variation selector — the emoji ones too, so `order:❤️` (U+2764 U+FE0F) is refused, `order:❤` is
    a key — and the code points the property reserves (`ignorable`);
  - no private-use character (`Co`) and no noncharacter (U+FDD0–U+FDEF, U+xFFFE and U+xFFFF of every
    plane) (`private-or-noncharacter`): their meaning is no one's but a font's or one system's;
  - no code point unassigned in the runtime's Unicode (`Cn`, `unassigned`): a later Node may give it a
    decomposition or make it a format character, which would refuse a key stored before. A code
    point never becomes unassigned again, so this rule never refuses a key it once accepted. NFC is
    stable for assigned characters too (Unicode's normalization stability policy). The other rules
    read a character's category (`Cc`, `Cf`, `Zs`) and `Default_Ignorable_Code_Point`. Unicode does
    not promise to keep those for assigned characters, and they have changed: U+00AD went from `Pd`
    to `Cf` in 4.0, U+200B from `Zs` to `Cf` in 4.0.1, U+180E from `Zs` to `Cf` in 6.3 (#587). So a
    newer Node may refuse a key an older one accepted, and during a rolling upgrade a key holding a
    character only the newer runtime assigns is refused by an older instance. Either way it is a
    refusal, never a second charge;
  - no U+2800 BRAILLE PATTERN BLANK, which renders as a blank but is a symbol (`blank`);
  - in NFC — "é" as U+00E9, never "e" + U+0301 (`not-nfc`). Refused, never normalized silently: a
    key changed on its way in would no longer replay what was stored under it. Normalize where the
    key is made (`text.normalize("NFC")`);
  - no `/child/` (`reserved-separator`, #1321d): the framework joins a child execution's checkpoint
    thread to its parent's with it (`<parent>/child/<id>`), and a tree's checkpoints are deleted by
    the root id each thread stores, so no id a caller picks or a generator mints may hold it.

  A text that breaks several rules is named by the first of them in this list — `KeyTextRule`'s
  order — wherever in the text each breach stands (#547 acceptance; #556's rules come after
  `spacing`, before `not-nfc`): `"a\tb\uD800"` is
  `lone-surrogate`, `"\u00A0order\t42"` is `control-character`.

  Any other character is a key as it is — CJK, Cyrillic, Hebrew, Arabic, emoji, astral planes —
  stored and compared byte for byte: no case folding, no NFKC, so `Order:42`, `order 42` and
  `order:４２` are three keys. `keyTextRuleOf(text)` says which rule a text breaks;
  a refusal is `IdempotencyError.InvalidKey` (`idempotency.invalid-key`) or
  `ExecutionError.InvalidThreadId` (`execution.invalid-thread-id`), with `rule` and a message naming the rule —
  never the key, which is not echoed in `onExecutionRejected` either. Checked by
  `runOnce`, `sendOnce` and every store's entry, for a key built by hand
  (`assertBusinessKey`, for a store of your own), before anything runs; a thread id at
  `app.execute` and `app.cancel`. A tenant id is held to the same rules at `app.execute`
  (`tenant: { tenantId }`), `app.resume` and `app.cancel` (#552: `validation.dto-invalid` naming `tenantId` and
  the rule, never the id) — `t\uD800` and `t\uD801` are both `t\uFFFD` in UTF-8, one tenant in a
  database, and an NFD or zero-width tenant id would be a second tenant of one customer. So do the
  operator's reads (#568): `app.auditLogOf`, `app.outboundCallsOf` and `app.pendingOutboundCallsOf`
  refuse such a tenant id before the store is asked (on SQLite `t\uD800` would read `t\uFFFD`'s
  pending charges and audit log); a trusted A2A request or MCP call under one is never deduplicated
  (its answer would be kept under `t\uFFFD`'s key); and its `onExecutionRejected` names the tenant
  `"default"`, never the id. A tree's two reads check its `rootExecutionId` the same way (#580)
  (`validation.dto-invalid` naming `rootExecutionId`: `r\uD800` would read root `r\uFFFD`'s audit log), and
  `agboss executions export --tenant` and `agboss generate eval-case --tenant` refuse such a tenant id
  (exit 2, `usage.option-value`, the rule named) instead of reading nothing. Who calls is held to
  the same rules (#589): `ownerId` at `app.execute`, `app.resume` and `app.cancel`, and a `Channel`
  pause's `actor` (recorded on the pause and in the records, read by the agent), refused
  before anything is read or written with `validation.dto-invalid` naming the field and the rule, never the id;
  a value that is not a text is `length`. Before, on SQLite and PostgreSQL an execute under
  `bob\uD800` created a thread stored as `bob\uFFFD`'s and then refused its own caller. A lone
  surrogate never reaches a step at all: the start's input is JSON, which refuses it. It is never sent to a model. The
  name is 1–100 of `[A-Za-z0-9._-]` (`IdempotencyError.InvalidName`, `idempotency.invalid-name`):
  it is part of the keys that go out.

- **The same fingerprint replays**, the first result back (`Replayed`), and names who made it:
  `outcome.replayedFrom` (`FencedEffectOrigin`: `executionId`, `nodeId`, `visitNumber`), also on
  the `onIdempotencyRun` / `onOutboundCall` events and their audit-log rows. The fingerprint is an
  HMAC-SHA256 of the canonical JSON — the `fingerprint` given, else `sendOnce` takes the
  request's — under `HMAC(idempotencySecret, "agboss/fingerprint/v1")`: the **application's idempotency
  secret** (#825), `@DatabaseStorage({ idempotencySecret })`, a `Secret` used for nothing else — so
  it is the same in every execution and on every instance and gives no guessable request away, and
  rotating the PII key or a provider's key changes no fingerprint. It is required once a component
  reaches `Idempotency` or a fenced-effect store (`[application.idempotency-key-required]`), and a
  key made without it is `IdempotencyError.SecretKeyMissing` — never an unkeyed SHA-256. The handle below is keyed by the PII
  key — stable across executions: the storage's `piiSecret`, the same on every instance. The fingerprint stays in the store's row: no read, kept record, export, event or audit-log
  row shows it. **Replacing the idempotency secret** (#825, #1628) takes two rollouts,
  never one. A business key is stored as its digest under the secret, so an instance that knows the old secret alone does
  not find what an instance with the new one has written, and would pay again:
  0. **Before you start,** every instance runs AGBoss 0.1.4 or later, its store package too. An older one can still send a
     call twice beside one that writes under the other secret.
  1. Roll out the old secret as `idempotencySecret` and the **new** one as `previousIdempotencySecret`. Every instance still
     writes under the old secret, and now also finds what is written under the new one. Wait until no instance of the
     rollout before is left.
  2. Roll out the **new** secret as `idempotencySecret` and the old one as `previousIdempotencySecret`.

  Two instances of neighbouring steps can work side by side, at the same moment too: one business key is one call, one
  effect and one queued root (`tests/app/idempotency-secret-rollout.test.ts` and the store contracts). A fingerprint is
  compared under both secrets (`EffectKey.previousFingerprint`, never stored). **Remove the old secret only when no row written
  under it is left.** A `ttl` counts from the end of a call or effect, and a pending call has no end yet: so wait until every
  call and run begun before step 2 was complete has ended, and from the last end the longest `ttl` more (with `Ttl.Forever`:
  never remove it). `app.pendingOutboundCallsOf` lists what is still pending. **A row whose secret is gone is not found.** It is no
  conflict, and nothing warns:
  - *Removed while a call is pending:* the same business key is sent again, under another key on the wire, and the other system is
    not asked about the first call. The old call stays pending, and the business key no longer reaches it.
  - *Removed while a completed call or effect is within its `ttl`:* the call is sent again, the effect runs again.
  - *Swapped in one step, no previous secret given:* both of the above at once, for every row there is, whichever instance is first.
  - *Swapped in one step, the old secret given as the previous one:* the new instances find the old rows. An instance that still
    knows the old secret alone does not find the new ones and sends again. This is safe only when every old instance has stopped
    before the first new one starts.

  To go back from step 2, roll out step 1 again and stay there: the old secret alone does not find what was written under
  the new one, so the new one may go only by the rule above. Before step 2 has begun nothing is written under the new secret,
  and step 1 can simply be undone. With all instances stopped, step 1 can be left out.
- **Another fingerprint is refused:** `IdempotencyError.KeyConflict` (`idempotency.key-conflict`:
  `effect`, `businessKeyHash?`), nothing run or sent. The handle is 12 hex characters of
  `HMAC(subkey, "business-key\0" + key)`, under a subkey derived from the application's PII key (the storage's `piiSecret`) — as `HMAC(piiKey, "agboss/business-key-handle/v1")`.
  Never a plain hash, which `order:42` would give away, and never the PII key itself: a handle must
  not equal the PII token of the same text, or errors would tie business keys to pseudonyms. Every
  other use of the PII key than its tokens derives a subkey under a label of its own. A key made
  outside an execution has no handle, and the error then shows none. A concurrent
  call of this instance under another fingerprint is refused the same way, never joined.
- **Any text is a fingerprint, the empty one too** (#574): a key with `fingerprint: ""` and one
  with none are two requests, refused against each other whether the first is stored or still in
  flight on this instance. The framework never makes `""` (none, or 64 hex digits); a key
  built by hand may. A store of your own keeps `""` as `""` — a column that turns it into `NULL`
  replays it as none, which `fencedEffectContract`'s case "an empty fingerprint is not none" fails.
- **A call in flight** belongs to its attempt's owner (`attemptOwner`). One this instance is sending
  now, whatever its key, is **joined** (`Joined`): the joiner shares a success or the other system's
  own error, and on anything else of the first call's — its hand-over, its cancel — makes its own
  call under its own frame — whatever the first call threw, an object or not. Under a business key,
  one written under a lease still **live** on another instance (`leaseStateOf` →
  `OutboundCallLeaseState.Live`: held at its token, not expired) is `OutboundCallError.InFlight`,
  nothing sent; `Ended` — released, or its token moved on — means its owner is gone. A holder
  releases its lease only once the attempts under it settled (renewed meanwhile) and never yields it
  under one, so a cancelled step whose client ignores its signal keeps its call in flight while it
  sends. The wait is bounded by the call's `timeout` (required, at most 24 hours), counted from the attempt's start, and by the instance's stop (`app.close()`'s
  timeout): past it the holder stops renewing without releasing, so the call stays in flight for
  `timeout` plus up to the lease's 30 s; a hung attempt no longer holds a yield back either,
  and a reclaim moves its token on. `leaseStateOf` then closes the expired lease in the same atomic
  step (`LeaseClosed`: released at the token it was held at), so its holder can neither renew it nor
  write under it again, and the call is recovered here; the close is an `OutboundCall` row of the
  caller's audit log, `LeaseClosed` with `closedLease` (the tree, the execution, the token), and a
  warning `outbound-call.lease-closed` (#825: rows written before, `lease-superseded` with
  `supersededLease`, are read under these names). The tree itself is then taken over as after any
  expiry — the next token, a `Takeover` row naming the holder and the token it held (the lease row
  is marked closed by a check, not by its holder: renewals, yields, reclaims and writes at that
  token all refused). An answer that comes back after that is
  fenced, not stored, and logged as an error, `outbound-call.answered-after-hand-over`. **A send
  still hung past this bound can coincide with a recovery and a resend; the provider must
  deduplicate on `call.idempotencyKey` (G1).** A tree that never yields keeps its lease — and the
  call in flight — until it ends or loses the lease. Once the
  owner is gone the next caller recovers, and only the winner of the compare-and-set sends.
- **A lost completion is never silent:** an attempt answered after a newer one took the intent over
  — both reached the other system; an answer or a definite failure (its `cause`) alike, and a call
  of this instance joined to it shares the error — fails the step with `OutboundCallError.Superseded` (#795,
  `outbound-call.superseded`: `call`, `target`, `operation`, `idempotencyKey`,
  `attempt`, `supersededBy`), never a normal outcome; its answer is not stored. The audit log's row
  (`AttemptSuperseded`, `supersededBy` naming the newer attempt) and an error `outbound-call.superseded` on
  the instance's log are written first, audit log or none (a unit runner); when the intent can no
  longer be read the newer attempt is "unknown" (`supersededBy: undefined`), never guessed. A step
  that must go on says so: `.onError(OutboundCallError.Superseded, …)` — check the other system first.
- **An answered call ends `Completed`:** a result that cannot be stored (above the limit, refused by
  the mask) is stored as a marker, `{"agboss:result-not-stored": "<code>"}`, with a warning
  `outbound-call.result-not-stored`, never `Failed` (which would send it again); the step gets the
  answer. A later call under the key fails with `OutboundCallError.ResultNotStored`
  (`outbound-call.result-not-stored`, `reason`: the code) — nothing sent, and
  never the marker as a result: read the result from the other system. A failure or lookup
  reason the mask cannot mask is `[redacted]`, with a warning `outbound-call.text-redacted`.
- **A key whose effect was undone is used up** (#1621): `runOnce` and `sendOnce` fail with `IdempotencyError.EffectUndone`
  (`idempotency.effect-undone`, with the effect's name and the key's digest) before anything runs or is sent. A new attempt needs
  a new key: [how to form one](Rollback#one-effect-is-undone-once-and-never-while-another-execution-relies-on-it-1621).
- **The key that goes out:** `call.idempotencyKey` is 43 characters of base64url — an HMAC-SHA256 of
  the call's tenant, name and business key (or step) under the application's `idempotencySecret` —,
  minted when the intent is recorded and kept by it: every attempt, the lookup and a replay see the
  same one, whatever the secret is by then (give it to the other system as its idempotency key;
  `call.shortKey(25)` is its first 25 characters, 16 to 43, for a gateway with a short limit). It
  names no business key, so `OutboundCallError.Unreconciled.idempotencyKey`,
  `OutboundCallOutcome.idempotencyKey`, `app.outboundCallsOf`, a kept record and its export show it
  as it is. A store keeps the business key as its HMAC too (never the text); while a secret is replaced
  (`previousIdempotencySecret`, in two rollouts, see above) a row is found by the digest under either secret — keep the
  previous secret until no row written under it is left, pending calls included: once it is gone, such a row is not found,
  and the call is sent again.
- **Stores:** the in-memory default; SQLite keeps business results in
  `fenced_effect_business_results` and business intents in `outbound_calls` under a unique index on
  `(tenant_id, name, business_key)`. `fencedEffectContract` and `outboundCallContract` carry the
  business-key cases (two scopes run once, a fingerprint conflict, a stale token refused, two
  instances racing write once, the lease check) and the races a port must make atomic, each run
  for several rounds in both orders: two moves from one read, two records of one business key, an
  ending against a newer claim, a write against its lease's release and the next take (which must
  land before the new holder reads, or be refused), and one business key's row moved under two
  leases at once, and an undo's mark against another execution that is to rely on the effect (#1621) — no lease lock serializes
  those, only the row's own compare-and-set. An effect's
  name is checked again at every store method, for a key built by hand.
- **What a gateway must do as well** — keys, lookups, retention, and the checklist that probes
  them: [Payment gateways](Payment-gateways); every payment race and what handles it:
  [Payment scenarios](Payment-scenarios).

## A store call that never answers (#928)

Every store call is bounded. A call a holder makes under its lease is bounded by the time it still
trusts the lease, fixed when the call starts, or by the lease's loss, whichever comes first; at the
bound the holder **abandons** the lease: its signal aborts as at the lease's local expiry, its
renewals and expiry loop stop, its token is no longer a fenced holder's — and nothing is released,
retired or announced as free. The lease expires in the store about 30 s after its last confirmed
renewal, and only then does another instance take the tree over, so recovery after a hung call
waits up to the lease; a late commit of the abandoned call lands under the old token before the
takeover or is fenced after it. The step is a hand-over: no `.onError`, no undo, no failed record
(P5). A lease renewal that does not answer is **not** a hand-over: the holder goes on while its
fence holds: a renewal is bounded at 5 s and the renewals run on a fixed cadence of a quarter of the lease, 7.5 s (one still in flight at its tick is skipped), so of the three tries inside the 29 s of trust any two may fail and the third confirm, and three in a row cost the lease — and `fence.renewNow()` before an
outbound send is the one renewal that hands over. Other calls (the sweep's look, a child's claim,
`acquire`, `requestCancel`) fail with `StoreError.CallTimeout` after 15 s and run again at the next
period. [Guarantees](Guarantees) P8, A19.

## Two applications on one lease store

Two applications, or two releases of one, may share a lease store. The retention sweep of each ends and collects only its own trees
(#1689): it goes by the build identity that the application wrote to its own records when it took the tree. Two things are left to
you:

- **All instances of one application name the same payload stores.** Before a tree's row goes, the sweep asks the stores of the
  instance it runs in. An instance without the file store that another one writes to finds nothing there and removes the row that an
  erasure by owner would find those files by. So when a release adds a store, first roll it out with the store configured and unused,
  and start to write to it once no older instance is left.
- **A renamed or retired application leaves its rows.** Nobody can prove any more that the trees were its own, so nobody removes them.
  You see it in `onTtlSweep`: the categories `the metadata of ended trees` and `the fence rows of ended trees` carry `notOurs`, how many
  due rows the look left. A number that stays above zero while every application on the store runs its sweep means that the application
  those rows belong to is gone or has another name now. They are small rows of ids, an owner and a thread; `eraseData` still finds them.

## Recovery

**The orphan look** (#939): a tree whose instance died in the middle of its end — its root's record
ended, a pause still open, its paused run or keys still stored — is found through the open pauses. Each
sweep reads a page of 50 (`findOpenAfter`, a cursor kept per instance and wrapped after the last page: every
open pause is visited within `ceil(open / 50)` sweeps); for a root whose record is `answered`, `failed` or
`guarded` the instance takes the tree's lease (a live holder ends its own tree, never raced) and runs the
whole idempotent end — keys, queued children, branch errors, pauses — on the cause its record gives. A root
still running or resting, one whose lease is held, one with no record here (another application's, on a shared
store) is skipped.

An execution whose instance died mid-step is continued by another instance, automatically (#265
S30). The record of a root is `ExecutionRecordStatus.Running` while its tree moves (a resume makes
it `running` again just before it records its decision, #850: a resume that dies between the two
leaves a `running` root that recovery continues with that decision, never a `paused` one whose
`Resolved` pause nothing would take). Every instance, at its start and then every
30 seconds (the lease length, through the framework's clock):

1. lists the `running` records (`ExecutionRecordRepository.findByStatus(ExecutionRecordStatus.Running,
limit, after)`, page by page);
2. tries each one's lease: a live holder renews it, so only a tree whose holder **died** (its lease
   expired) or **stopped** (released it) is taken, with `token + 1`; of two instances sweeping
   at once one gets it;
3. continues the tree from its **last checkpoint**, taking a decision a resume recorded meanwhile
   first (a `Resolved` pause). Every step that finished keeps its writes — every step is
   checkpointed before the next one starts — so **only the interrupted step runs again**; a
   side-effecting tool keeps its effect once through `executionContext.step.idempotencyKey`;
4. checks compatibility as `app.resume` does ([ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots),
   #1465): a root whose last build is not this one is continued when the two builds' resume snapshots are the same or
   the relation between them finds no problem at the node it rests at, and this build's `buildSequence` is not below that
   of the build that took it last. Otherwise it is left to an instance that can (a rolling deploy) and logged once —
   an older instance never takes what a newer one touched — and, once no live build can continue it, held
   (`no-compatible-build`, [Guarantees](Guarantees) R11). A prompt, a model or a body of `execute` changes nothing the
   snapshot holds: a deploy that only edits them strands nobody, a child's included; the workflow's `onIncompatibleResume`
   decides only what the relation refuses.

An instance that caps its steps (`@Application({ executionLimits: { maxConcurrentSteps } })`, #332) starts at most as
many recoveries per look as it has free step slots, and none while it is full
([An instance's cap on steps](#an-instances-cap-on-steps-332)).

**A step that takes its process down each time is not started without end** (#1878). `@Application({ recovery: { maxTakeovers } })` (default
`3`, a whole number from 1, else `[limits.max-takeovers-invalid]`; `false`: no limit) is the number of takeovers without progress at which the
tree is **held** (`HoldReason.TakeoverLimit`, [Held executions](Held-executions)) before the step starts once more, never failed: its last step
may have taken effect. With the default a step that kills its process starts three times. From the second such takeover on the log warns
(`execution.taken-over-again`): how many times, and in which step.

- **What counts**: a holder that died, or hung until its lease ran out — a `SIGKILL` and a lost lease are one takeover, written down before
  anything runs again. An orderly stop, a drain, a rolling deployment that stops its instances in order, `app.pause` and `app.liftHold` do not.
- **What is progress**: anything finished since the last takeover — a step, one branch of several, a turn of an agent's loop, a step of a child
  in the same process. The count then begins anew. `app.liftHold` begins it anew for the whole tree.
- **A child on another worker or in a process of its own** has a count of its own, at its own position: when its worker dies there too often
  the whole tree is held, and the child starts again only after the lift. The takeover of its waiting parent is not counted for it.
- **In a rolling deployment** the instance that finds the dead holder may be of a build that may not continue the tree. It writes the death
  down before it gives the lease back, and the next instance that may continue counts it.
- **An undo counts like a step**: when the process dies again and again while it finishes the undo of a tree that failed or was cancelled, the
  tree is held with the undos it still owes, never given up and never ended as cancelled. Each finished undo begins the count anew. After the
  lift the undos left are run; `app.stop` ends such a tree and undoes nothing more.
- **A process that dies while it reads the tree** — a checkpoint too large for its memory, a codec that takes it down — counts as well: a take
  over a dead holder writes down that it is about to read, before it reads. At the limit the tree is held without another read, so the held
  output names no step and no cost. `app.stop` ends such a tree unread, with a record that has its header only; `app.cancel` is refused
  (`ExecutionError.HoldUndoBlocked`) until the lift, for its undo cannot be read.
- **What the hold says**: `detail` of `app.listHeld` and `agboss holds list` name the step (or the undo) and the number of deaths.
- **Several trees held at about the same time may have one culprit.** A process that dies takes every tree it moved with it, and each of them
  counts the death unless it finished something since its last one. A tree whose steps are long is held beside the one that kills the process:
  look at the step each `detail` names, repair the one that takes the process down, and lift the others. Where long steps share a process with one
  that may take it down, raise `maxTakeovers`, or give that step a process of its own (a child with `placement: ChildPlacement.IsolatedWorker`).
- **The limit is a count, not a lock**: a store that fails between the count and the hold gives the step one more start, and the next death
  holds the tree. A step that calls a sibling on another worker counts a takeover anew when that sibling's status changes meanwhile, which
  happens at most a few times for each sibling. A step that blocks the event loop so long that the calls of other trees run out of time is
  taken for an outage by that same instance when it takes the tree back; it is held at ten times the limit then. A longer limit does not help there, isolation does.
- **An outage of a store does not count** (#1878). A lease store or a database that cannot be reached ends the leases of healthy holders, so an
  instance that could not reach a store itself in the last minute (a lease and a look), on a call that was not for this tree, takes it over
  without counting and logs `execution.takeover-spared`. What says so: any error of the lease store as it takes, renews, yields
  or gives back a lease, but its refusals (an error of its other calls, such as a count for an autoscaler, ends no holder), a call that was not
  answered (`StoreError.CallTimeout`, `StoreError.OutcomeUnknown`), and `StoreError.Unavailable` unless the store itself answered it (a
  deadlock, a failover). A failed call for the tree itself says nothing to the instance that takes it over. Its holder may say so, though: one
  that gives the tree up while it lives, because a store could not be reached (the same errors), writes that down with the token of its lease,
  and the takeover of exactly that lease is not counted, so a single root waits through an outage of its checkpoint store. A process that died
  has written nothing and counts, and so does one that could not write it down, or that stood still itself: a step that blocks the event loop,
  or a host that was suspended, lets the same calls run out of time, and that is no outage. Nor is a fenced effect whose own work took half of
  the call's time limit or more (a model asked inside `Idempotency.runOnce`): it would outrun the limit under every holder, so it counts. So **a long work
  during an outage counts once per lease**: three such takeovers in a row hold the tree though the store was down, and `detail` of the hold says
  that the work took at least half of the limit. When the framework's bound ends the call, a statement of the work that hangs is counted as the
  work's time. Do the slow call before the effect, or raise the store's command timeout, and lift. A timeout
  with a `cause`, the store's own statement that ran out of time, is an outage, and so is a lost connection, however long the work took. At
  **ten times** `maxTakeovers` in all, counted or not, the tree is held (`HoldReason.TakeoverCeiling`): the step may be what brings the store down.
- **A root of the durable queue whose worker dies before its first checkpoint** counts too (#1878): it is started by a claim each time, never
  recovered. While it is held its row stays claimed, so no worker starts it; after the lift the next sweep puts it back in the queue. The
  worker takes the lease before it opens the payload (#1895), so a payload that ends its worker as it is decoded or validated is held as well,
  and stays closed until the lift; when its ingress died before it had written the record, the history shows it with an empty task line until then.
  A payload that this worker cannot read (no key, an unknown codec) goes back to the queue and never counts.
- **A tree that only waits** — for a person, an external task, a child on another worker — is never held for it, however often its instances
  die. A step that already took its answer works, and counts. A position that cannot be read counts as progress.
- **What it writes**: up to three keys of the tree per takeover, at most ten times `maxTakeovers` takeovers at one position, and one per lift, removed with the tree's other keys. A takeover takes at least a
  lease length, so a tree that lives a year and loses its process once a day has about a thousand.

In a rolling deployment the build that accepted an answer and the one that finds it may ask for different forms (#1614). Under
the lease, before the pass, every recorded answer is checked against this build's form. If one lacks what the form
requires, or has a field the form does not know, at any depth, this build takes nothing of the execution: it stays `running` for a
build whose form takes the answer, and nobody who answers meanwhile is refused for it. The warning
`recovery.incompatible` names the pause and the fields, never a value; each instance repeats it every hour while the
answer waits, with the time it was recorded. `agboss.instance.resume.skipped_answer` counts each pause once per instance. If no such build comes back, `app.cancel` ends the execution.

The same holds for a child on another worker, at any depth: the instance that holds the root can use the answer, the worker that
claims the child cannot. That worker takes nothing and rests the child. The child is queued once more, now only for a worker whose snapshot is the
holder's. If none claims it within 30 seconds, `app.resume` returns the execution as paused, its answer recorded and its child queued: a
worker of that build that starts later takes both. Nothing hands the answer down again meanwhile, and the holder logs
`recovery.incompatible` every hour. While a step of another branch still runs, only the worker that could not use the answer has warned:
the holder starts to when nothing but the child is left to wait for. The rest of the execution goes on: answers to its other questions are taken, their deadlines
pass in time, and a pause or a cancel holds for the child as well.

Each recovery of an execution somebody lost is logged (`execution.recovered`, a warning in the application's
[log](Observability#the-frameworks-log) with its `executionId` and `tenantId`; a worker that takes a recorded answer
from an execution at rest logs nothing, it is ordinary work; a root left to a
compatible instance is `recovery.incompatible`, a failed one `recovery.failed`) and traced, and
observers get `onExecutionResume` with `reason: ResumeReason.Recovered` (`decision` when it took a
recorded one), then `onExecutionEnd` / `onExecutionPause` / `onExecutionError` as for any pass.

<!-- snippet-context
import { Observer, ResumeReason, type ExecutionResumeEvent } from "@agboss/core";
-->

```ts
@Observer()
export class RecoveryCounter {
  onExecutionResume(event: ExecutionResumeEvent): void {
    if (event.reason === ResumeReason.Recovered) {
      // an instance died or stopped while this run moved: count it, alert
    }
  }
}
```

**The same sweep keeps the pause records small** (#267 S107): at each look it removes, across
tenants, the resolved pause records (`Taken`, `Cancelled`) resolved more than
`@Application({ retention: { pauseRecords } })` ago — default `hours(24)` —
through `PausedExecutionRepository.deleteByResolvedAtBefore(cutoff)`, `cutoff` = the `Clock`'s now minus
the retention. Every instance may run it; it is idempotent. Within the window a late answer to a
taken or withdrawn pause gets `PauseError.Closed`, after it `PauseError.UnknownPause`; a `Pending` pause is
never removed ([Pauses → a pause's life](Pauses#a-pauses-life)). A project's own
`PausedExecutionRepository` implements `deleteByResolvedAtBefore` too — one statement over the records'
status and `resolvedAt` (`SqlitePausedExecutionRepository`: an index on `(status, resolved_at)`). Who
answered each pause is not in these records: it is written into the execution records when the
pause is resolved (`ExecutionRecordRepository.savePauseAnswer`), so the sweep never changes
`result.record.pauses`.

A free-text reply (`app.resume({ pauseId, reply })`, #267 PR 3) is read on the instance that got
the call, before the pause is resolved and before the tree's lease is taken: the interpreter's
model call holds no lease, and its spend reaches the tree's budgets through the shared ledger at
once, whichever instance then moves the tree.

**A graceful stop** (`app.close()`, SIGTERM — [App → app.close()](App#appcloseoptions)) first stops
the instance's own sweep, waits for its running executions, and interrupts what is left a grace
before the end of the shutdown timeout (default `seconds(25)`; the grace `min(seconds(5), 20 %)` of
it, #367 S3): each releases its lease and stays `running`, so another instance takes it at its next
sweep, without waiting for the lease to expire. An
interrupted pass ends before the step bodies that ignore their signal return (LangGraph's
`invoke` / `stream` reject first, #340 S2), so the instance tracks every running body — an agent's,
a router's or an action's visit, a branch, a tool call — per tree, in process (#367): a tree's
lease is released only once its bodies returned, and `onDestroy` runs only once every body did,
both at the latest at the end of the shutdown timeout — the grace is spent on them, so the instance
ends within its shutdown timeout (`app.step-still-running` names a body still running then;
`close({ timeout: 0 })` stops waiting at once). Another instance therefore never reruns a step — the same action, the same
idempotency key — while its first run is still going here.

## Pause notices and the pause timers (#940)

Every change of a sent pause writes its notices — `opened` to the listeners, `closed`, and
`answerNotTaken` for an answer never applied — into one ordered mailbox per pause and receiver, in
the **same store transaction** as the change (`PausedExecutionRepository`: `claimNoticesDue`,
`ackNotice`, `retryNotice`, `setAsideNotices`, `setAsideStaleNoticesBefore`). Any instance delivers
them: the one that wrote them looks at once (the fast path, not awaited by the run, the resume or
the cancel; `app.close()` waits for it within the shutdown timeout), every instance looks again at
the **pause timers'** tick (every 5 s: one loop for the looks of the pause features, each in its own
`try/catch` — a failing look is `pause-timers.failed` and the others and the next tick go on;
`app.checkLiveness()` reports a stale tick as the component `pause-timers`, beside `recovery-loop`).
A look claims up to 50 mailboxes for the instance's receivers (its channels that listen to a notice
and its listeners) for 60 s — one mailbox per claim, so a stuck head never holds another — tells the
head notice in the pause's frame and acknowledges it only after the receiver returned. The claim is
renewed while the receiver runs (every 20 s, each renewal bounded to 5 s, `renewNotice`), so a hook that
runs under a tool's `timeout` of minutes, or a chain of notices longer than a minute, is never called
again beside itself (#1131); a renewal never revives a lapsed or lost claim. An instance
that dies before the acknowledgement leaves the notice to the next claim, which delivers it again
under the same `deliveryId` — at least once, never zero times; a zombie's late acknowledgement
changes nothing (it needs the claim's token and an unexpired claim). Two instances never deliver one
mailbox at once; the order within it is kept. A receiver that fails is retried at 1 s × 2^attempts (at
most 5 min); a mailbox whose head is older than `retention.pauseRecords` is set aside (`pause.notice-dead`),
and one that no instance claims — a listener a rolling deploy removed — is set aside by the recovery
sweep's retention step (`pause.notice-recipient-unknown`). The fault scenarios 21, 21b and 21c kill a
pod holding a claim, after a delivery and before its acknowledgement, and right after a resume
committed: the invariant `notices-once-each-in-order` holds on every store set.

## Expiring a pause (#941)

Every instance's pause timers (every 5 s, on the `Clock`) look for expiries:
`findPendingByExpiresAtBefore(now, 50, after)` reads the pending pauses whose deadline passed (every tenant,
the earliest first), page by page, grouped by their tree's root; the root's record names the workflow that
moves it (a root of another application on a shared store is skipped). The look is one sweep with a keyset
cursor `after` — the last pause of the page before, in `(expiresAt, tenantId, pauseId)` order (#1070): a
pause nobody here can move (another application's tree, a removed workflow, an incompatible version, a tree
in use) stays pending and is passed, so 50 of them never hide a later deadline; the next sweep starts again
from the earliest. Each root's expiry is **started, not awaited** (#1071): the handler and the pass after it
run beside the timers' tick (the pass's steps take the step slots), at most `maxConcurrentSteps` roots at a
time, a look cut short by the cap going on from where it stopped; so a 30 s step after an expiry never makes
`app.checkLiveness()` report `pause-timers` stuck, and `app.close()` waits for the expiries in flight. A
run that fails after its expiry (its run deadline, an uncaught `fail()`) ended as its record says: it is
not a failure of the expiry (`pause.expiry-failed` is warned only for the machinery's own failures, #1074).
Per root, under the tree's lease:

1. the lease is taken only if free — the holder's drain, or a later look, does it (one instance asks the
   channel; the others skip);
2. a cancel request (or an undo under way) ends the tree as at any take: **a cancel beats an expiry**;
3. a root whose record is `running` is skipped — its holder's drain expires the pause before it rests, or
   recovery continues it; an ended root has its end finished (the orphan look's path);
4. a resting root with a pause due has its record made `running` again **first** (#850's order), then each due
   pause is expired — the channel's decision asked in the pause's frame, then the store's compare-and-set
   `expireByTenantIdAndPauseId` (one closer per pause, I1) — then the pass that takes it runs under the same
   lease (`ResumeReason.Expired`, announced once, with a decision or without).

A pod that dies after the mark and before the record leaves a `running` root at a pending, due pause:
recovery continues it, its drain expires the pause before the tree rests, the channel may be asked
again, one decision is recorded. A pod that dies after the record leaves a `running` root with a closed
pause: recovery continues with it, the channel is asked no more. **Never a `paused` root beside a closed
pause.** A pass never rests on a due pause: at every rest the holder expires its own tree's due pauses first
(a pause of a parallel branch whose sibling still runs waits, and is refused answers from its deadline on).
Fault scenarios 24–24e (SQLite pods, `kill -9` and `SIGSTOP`) and the invariants `one-expiry-decision`,
`no-paused-root-with-closed-pause`, `no-answer-after-deadline` prove it; the sabotages — an expiry outside the
compare-and-set, a forgotten root mark, a cancel mark that never lands — each fail them.

**The reminder look** (#942) is a second look of the same timers' tick: `findPendingByRemindAtBefore(now, 50, after)`
pages through the pending pauses whose `remindAt` passed, with the same keyset cursor, and hands each — started,
not awaited — to `remindByTenantIdAndPauseId`, which writes the `expiring` notice to the channel's and the
listeners' mailboxes **and** clears `remindAt` in one store transaction. No lease is taken and no tree moves: any
number of instances looking at one tick remind once, a pod that dies before the transaction leaves the pause due
for the next look, and one that dies after leaves the notice to the mailbox's at-least-once delivery. A pause of
another application on a shared store is passed. A look that fails is `pause.reminder-failed`
(`LogLevel.Warn`, with the tenant and the root execution); the others and the next tick go on. A timeout change
(`app.setPauseTimeout`) writes `remindAt` again, from the new deadline, in the same compare-and-set as the deadline.

**The re-send look** (#946) is a third look of the same tick: `findPendingUnsentReassignedBefore(now − 30 s, 50, after)`
(a keyset cursor, as the reminder look) reads the replacements of a reassignment (`app.reassignPause`) that are still `Pending` and unsent 30 seconds
after they were made — the instance that reassigned died, or its channel failed, between the store's transaction
and the new message — and each is sent again by the workflow of its tree, in the pause's frame, with
`ChannelAsk.replaces` and `assignee` as the first time, then marked sent (`markSent`'s compare-and-set keeps one
`opened`). No lease is taken and no tree moves. `send` is at-least-once — two instances' looks, or a look and
the call itself, may ask twice: the channel deduplicates by the new `pauseId`. A pause of another application
on a shared store is passed; a send that fails is `pause.resend-failed` (`LogLevel.Warn`), the others and the
next tick go on, and a replacement already in flight on this instance is not started again.

## The audit log (#501)

A takeover of a tree's lease is silent for the tree — a recovery goes on from its last checkpoint
— but not for its operators: each one is a `Takeover` row of the **audit log**, an append-only
infrastructure contract, `ExecutionAuditLogRepository` (the in-memory default,
`SqliteExecutionAuditLogRepository` of the SQLite storage, a project's own one proven by
`executionAuditLogContract` of [`@agboss/core/testing/contracts`](#writing-your-own-store-the-published-contract-suites-481)),
and an [`onExecutionLeaseTakeover`](Observability#lease-takeovers-501) after it:

- **who and at which token** — `holderInstanceId` and `token` (the new `executionContext.fence.token`),
  and `previousHolderInstanceId` / `previousToken` when the lease store names the holder whose lease
  had **expired**: `acquire` returns it as `ExecutionLease.takenOverFrom`, never after a release or
  for a first lease. It is optional, so a store from before #501 still works — its takeovers name no
  previous holder;
- **why** — `LeaseTakeoverReason.Recovered` (the sweep continues it), `Unwinding` (the sweep
  finishes its undo), `Cancelled`, `Resumed`, `RemoteChild` (a worker reclaims an `AnyWorker`
  child), `Reclaimed` (a parent took its lease back after waiting for remote children, at a new
  token, no previous holder). A takeover is a take whose store names an expired holder, and every
  take of the recovery sweep, an undo's takeover, a reclaim and a reclaim; a lease released at a
  pause and taken by the resume is none, and so is a take of work already over — a finished child, a
  root whose record no longer runs ([#520](#finished-work-is-never-taken-over-520));
- **the head checkpoint** (`checkpointId`) the taking instance continues from, where it reads it.

**A step handed over** is a `HandedOver` row (`StepHandedOverRecord`) and an
[`onStepHandedOver`](Observability#hand-overs-501): the step that stopped (`step`: `nodeId`,
`visitNumber`, `idempotencyKey`), `reason` (`LeaseLost`, `Fenced`, `ApplicationStopping`), `site`
(`Step`, `Tool`, `ToolInterceptor`, `Compensation`, `Branch`, `Child`), the stopped holder and its
`token`, and `observedToken` for a refused write — once per error, at the innermost site, written
before the moving call rejects. So the public log alone tells two zombies apart:

| What the old holder did                                  | Rows of its tree                                                                                                                                                            |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| woke, reached its idempotent write and was refused       | `takeover` (the new holder), `idempotency-run` `ran` (the new holder's write), `idempotency-run` `refused` (`token` 1, `observedToken` 2), `handed-over` (`reason: fenced`) |
| woke, reached a write of its own fencing and was refused | `takeover`, then `handed-over` (`reason: fenced`, `site`, `token` 1, `observedToken` 2)                                                                                     |
| froze or died before it reached a step again             | `takeover` (and the new holder's `idempotency-run` `ran`) only                                                                                                              |
| wrote, then crashed before its checkpoint                | its `idempotency-run` `ran`, the `takeover`, then the new holder's `fenced-effect` `replayed` (`writtenToken` 1): no second write                                           |

<!-- snippet-context
import {
  ExecutionAuditEventKind,
  IdempotencyRunEventOutcome,
  HandOverReason,
  type App,
} from "@agboss/core";
declare const app: App;
declare const rootExecutionId: string;
-->

```ts
const rows = await app.auditLogOf({ tenantId: "acme", rootExecutionId });
const refused = rows.some(
  (row) => row.kind === ExecutionAuditEventKind.HandedOver && row.reason === HandOverReason.Fenced,
);
const replayed = rows.some(
  (row) =>
    row.kind === ExecutionAuditEventKind.IdempotencyRun &&
    row.outcome === IdempotencyRunEventOutcome.Replayed,
);
```

**A call that leaves the system** (#505, [above](#calls-that-leave-the-system-505)) is an
`OutboundCall` row (`OutboundCallEventRecord`) per move: the step, the call's `name`, `target` and
`operation`, the intent's `status` and `attempt` after the move, and `outcome`
(`OutboundCallEventOutcome.Recorded`, `Sent`, `Replayed`, `Reconciled`, `NotSent`, `Unknown`,
`Failed`, `Joined`) — never the request or the result. A crash before the answer reads `recorded`, the
`takeover`, then the new holder's `reconciled` (or `not-sent` and `sent`): the call went out once.

**A tool's answer withheld** (#1763, [PII policies](Core-PII-Policies)) is a `ToolAnswerWithheld` row (`ToolAnswerWithheldRecord`): the
tool ran, something failed on its answer, and nobody got it. It has the step, the `tool`, the `reason` (`ToolAnswerWithheldReason`) and the
`callHash`, and is written as it is, not masked: the detector that would mask it may have just failed, and it holds the tenant,
ids and the tool's name only, never a thread or an owner. A call's id is the model provider's own text, so the row keeps a hash instead: the SHA-256 (hex) of the
step's `idempotencyKey`, a zero character and the `callId`, which finds the row of a call whose id you have.

A kept execution ([Execution history](Execution-history)) carries its tree's rows as they stood when
it was saved, `ExecutionHistoryRecord.auditLog`, and so does its line of `agboss executions export`.

The rows carry identities and tokens only — never a payload — masked like observer events (a withheld answer's row as it is). They are
**always written**, whatever `retention.executionRecords` says, before the observers hear of them, and
read while the tree runs, from any instance, through the public API:

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare const rootExecutionId: string;
-->

```ts
const rows = await app.auditLogOf({ tenantId: "acme", rootExecutionId });
const takeovers = rows.filter((row) => row.kind === "takeover");
```

Another tenant's tree has none. The recovery sweep removes the rows older than
`@Application({ retention: { auditLog } })` (default `hours(24)`, on the `Clock`). A audit log that
cannot write is a warning (`audit-log.failed`) and never reaches the takeover.

## Cancelling from any instance

`app.cancel(threadId, { tenantId, ownerId })` reaches the thread's execution on whichever instance
moves it (#360) — behind a load balancer a cancel lands on a random instance. Access is checked as
always (`ExecutionError.UnknownThread` for another tenant's or an unknown thread, `ExecutionError.ThreadOwnerMismatch` for
another owner, `onExecutionRejected`), then:

1. **this instance runs it** — it is aborted at once; before the abort the tree's durable **cancel
   mark** is written (below, #909), so `app.cancel` resolves only once the cancel is fenced on every
   instance, and rejects with the store's error — nothing aborted, a retry is idempotent — when the
   mark cannot be written;
2. **it is paused** — it is dropped through the shared `PausedExecutionRepository`, its pauses
   withdrawn, as before;
3. **otherwise** every `running` root record of the thread gets the mark and a **cancel request**: the reserved
   tree key `@agboss/cancel-request` of the shared `ExecutionTreeRepository` (`{ requestedAt,
ownerId }`, `saveIfAbsentInTree`, so two cancels write it once). The records are then read
   again: still `running` → `{ cancelled: true, isUndoPending: true }`; paused meanwhile → the cancel waits for the
   holder's lease and ends the tree as cancelled, up to `compensationTimeout`; ended meanwhile → the request is removed with the
   tree's keys and `cancelled: false`. A finished execution gets `cancelled: false` and
   nothing is written.

The holder reads the request **after every lease renewal the store confirms** — the background one
every 7.5 seconds and the one before each checkpoint write — and before its tree rests paused. A found
request aborts the pass with `ExecutionCancelledError` (`thread "…" was cancelled`, the message of
a local cancel): the tool loop starts no further model or tool call, the record is `cancelled`,
`onExecutionCancel` fires once (on the holder's instance) and the holder's `execute` / `resume`
resolves cancelled. A store error reading the request is not a failure: it is read again at the next renewal.

**Cancel is a hard fence (#909, [ADR-0030](ADR-0030-A-cancel-is-a-fence)).** Every path that
cancels a tree — a local `app.cancel`, a remote one, a paused tree's, an A2A `CancelTask` — first
writes the tree's cancel mark with `ExecutionLeaseRepository.requestCancel(tree)`: durable on the
lease store's database, keyed by the tree's root, idempotent, changing no lease. From then on every
fencing store of that database refuses, in the transaction that checks the lease, a **new**
idempotent write (`runOnce`), outbound call intent (`saveIfAbsent`) or attempt (`markPending`) of the
tree with `ExecutionError.CancelFenced` (`execution.cancelled.fenced`, a cancel — never a hand-over):
nothing is written or sent, so a holder that has not read the request yet — up to a renewal, 7.5 s —
cannot charge. What stays: a result stored **before** replays; the tree's own **undo** (the key of a
step that compensates another, `isCompensation`) is never refused, so the unwinding can refund; a
child's key is fenced by its **root's** cancel; the end of an attempt claimed before the cancel
(`markCompleted`, `markFailed`) and every read are accepted. A stale token is still
`ExecutionError.Fenced` — a hand-over first. The step that met the refusal stops the tree as
cancelled **at once** (not at the next renewal): it is told (`onIdempotencyRun` / `onOutboundCall`
with outcome `cancelled`, and the audit log), the holder aborts its own pass, the open undos run
under its lease and the moving call resolves cancelled. The guarantee is P7 on
[Guarantees](Guarantees): once `app.cancel` has resolved no effect runs for the tree but its undo's;
a write already inside its transaction may finish first, and a send already claimed may still be
answered and recorded. A mark is permanent (#1117): no retention lifts it, by age or otherwise, and it lives on the tree's own fence row (#1336), kept as the execution ids are (one per cancelled tree).

**The request is durable.** An instance that takes a tree's lease reads it first: a waiting
`resume` ends the tree as cancelled and resolves cancelled; recovery ends a
`running` root with a request instead of continuing it — on an instance of **any** config version,
since ending runs no graph (a root of another deploy without a request is still left to a compatible
instance). Ending without a pass fails the record, drops the paused run, withdraws its pauses,
removes its keys and fires `onExecutionError` once; there is no `onExecutionResume`.

**Known window.** An execution's `running` record is written after its budgets are opened and its
thread's compactions ran; a cancel from another instance before that moment finds nothing and
returns `{ cancelled: false }` (on the instance that started it the cancel still stops it).

**Reserved keys.** Tree keys starting with `@agboss/` belong to the framework — do not write them
from your own components ([below](#the-shared-state-of-one-request)).

## An undo interrupted mid-way

An execution that ends without a finish undoes its open undoable actions before it ends
([Rollback](Rollback#an-execution-that-ends-without-a-finish)). The undo is durable (#340 PR 4):

- before a root's undo starts, the holder writes the reserved tree key `@agboss/unwinding`
  (`{ reason, cause }` — why the tree ends: `CompensationReason.ExecutionFailed` or
  `ExecutionCancelled`, the error's name and message, and its durable record — #598: its class line
  by code and its causes, so the instance that finishes the undo routes the failure as the first
  one; the first one written is kept), and after
  each undo action that succeeds `@agboss/compensated/<compensationKey>` (the automatic undo's own
  key, `<step key>:compensation`); a child's own undo writes `@agboss/unwinding:<childExecutionId>`;
- the root's record stays `running` until the undo ended — only then is it failed with its final
  error ([Rollback](Rollback#an-execution-that-ends-without-a-finish)) — so a stop (`app.close()`
  interrupting the undo at its shutdown timeout), a crash or a lost lease mid-undo leaves a
  `running` root with `@agboss/unwinding` for the recovery sweep;
- **whoever takes the tree's lease next** reads the key: recovery checks it before the
  compatibility check (like a cancel request, on an instance of any config version), and a waiting
  `resume` or a recovery at its lease take too. Found, the remaining undos run on the checkpoint
  state (pending writes applied, the children's namespaces included), the ones marked done skipped,
  then the tree ends failed with the recorded reason — its record failed, its pauses withdrawn, its
  keys removed, `onExecutionCancel` for a cancel, `onExecutionError` once (an `AGBossError`
  with the original message for a failure; `ExecutionError.CompensationFailed` when an undo failed) — and no
  pass runs; the log says `compensation.recovered`;
- **a child re-entered mid-undo** — the root's pass continued from its checkpoint, the child's step
  run again — reads its own key before its next step: found, the child takes no step, finishes its
  undo the same way and raises its error again, which its parent's side path may take.

An undo that failed is not marked done: the next holder runs it again. Each undo action gets the
same idempotency key on every instance, so an undo service that honours it sees one undo.

## The shared state of one request

`ExecutionTreeRepository` keeps keys under the request's root execution: visible to the whole tree
of executions at any depth and on any instance, invisible to other requests, removed when the tree
finishes, fails or is cancelled (a pause keeps them). `saveIfAbsent` is atomic — of two branches
claiming one key exactly one gets `true`. Keys starting with `@agboss/` are reserved for the
framework (`@agboss/cancel-request`, [above](#cancelling-from-any-instance); `@agboss/unwinding`,
`@agboss/unwinding:<childExecutionId>` and `@agboss/compensated/<compensationKey>`,
[above](#an-undo-interrupted-mid-way)). Keys come from
identifiers in DTOs, never from text:

<!-- snippet-context
import { Text } from "@agboss/core/dto";
export class SubtopicDto {
  @Text({ prompt: "the subtopic's id" })
  subtopicId!: string;
}
export class SubtopicClaimDto {
  @Text({ prompt: "who researches it" })
  researcher!: string;
}
-->

```ts no-check: the tree repository's methods take the tree (`saveIfAbsentInTree`) since #1321; the store follow-up rewrites this example
import { ExecutionTreeRepository, Tool } from "@agboss/core";

@Tool({
name: "claim-subtopic-tool",
description: "Claims a subtopic once per request",
effect: "at-least-once", reason: "the claim is a saveIfAbsent in the tree's store: a repeat finds the claim made",
input: SubtopicDto,
output: SubtopicClaimDto,
deps: [ExecutionTreeRepository],
})
export class ClaimSubtopicTool {
constructor(private readonly executionTreeRepository: ExecutionTreeRepository) {}

async execute(input: SubtopicDto): Promise<SubtopicClaimDto> {
const claimed: boolean = await this.executionTreeRepository.saveIfAbsent(
`subtopic:${input.subtopicId}`, // by identifier, never by normalized text
true,
);
return { researcher: claimed ? "this branch" : "another branch" };
}
}

````

## PII tokens across instances

A `tokenize()` token is an HMAC of the value (under the pseudonym key derived from the PII
key, #1269, and the tenant id), so one value is one token only under one key and within one tenant
([Guards → PII policies](Guards#pii-policies), [the key hierarchy](Guards#the-pii-key-hierarchy)). With `@DatabaseStorage({ piiSecret })` every instance
has the same key: one value of a tenant is one token everywhere. Without it (S94, #334) the key is the
**execution's**: each root execution makes a random one when it starts and keeps it in its
checkpoint (the state's `piiKey`, next to its token map `piiTokens`); its child workflows get it
with the tokens. Whichever instance continues it — `app.resume` on another instance, a recovery
after its holder died — reads the key from the checkpoint, so a value the model saw as
`<author:3f9a1c5e7b2d8046>` before the pause is `<author:3f9a1c5e7b2d8046>` after it, in the parent and in its children
alike. Another execution gives the same value another token. The key never leaves the checkpoint:
traces show it as `***`, and logs and traces mask with a key of the instance. A checkpoint written
before #334 has no key: its execution goes on with the key of the instance that continues it.

## Your own implementation

A project's implementation `extends` the contract and is listed in `@Application({ providers })`
(`<Qualifier><Contract>`, e.g. `RedisExecutionLeaseRepository`). Its operations are atomic, and it
decides expiry by the store's time (#533: `deps: [StoreClock]` — the database's own clock in each
statement, or the test's when one is injected), never by the calling instance's `Clock`; `duration` is
a duration, and every take and renewal answers the time left (`remaining`):

<!-- snippet-context
@Injectable()
export class LeaseTableService {
  insertIfFree(_tenantId: string, _rootExecutionId: string, _lease: number): Promise<ExecutionLease | undefined> {
    return Promise.resolve(undefined);
  }
  extendIfHeld(_executionLease: ExecutionLease, _lease: number): Promise<Milliseconds | undefined> {
    return Promise.resolve(undefined);
  }
  deleteIfHeld(_executionLease: ExecutionLease): Promise<void> {
    return Promise.resolve();
  }
  markYieldedIfHeld(_executionLease: ExecutionLease): Promise<Milliseconds | undefined> {
    return Promise.resolve(undefined);
  }
  nextEpochIfHeld(_executionLease: ExecutionLease, _lease: number): Promise<ExecutionLease | undefined> {
    return Promise.resolve(undefined);
  }
  markFinishedIfHeld(_executionLease: ExecutionLease): Promise<void> {
    return Promise.resolve();
  }
  insertIdIfAbsent(_identity: ExecutionIdentity): Promise<boolean> {
    return Promise.resolve(true);
  }
  insertCancelIfAbsent(_tree: ExecutionTree): Promise<void> {
    return Promise.resolve();
  }
  selectCancelMark(_tree: ExecutionTree): Promise<boolean> {
    return Promise.resolve(false);
  }
  selectOne(): Promise<void> {
    return Promise.resolve();
  }
}
-->

```ts no-check: the lease contract grew (stop and pause marks, #1341); the store follow-up rewrites this example
import {
  ExecutionLeaseRepository,
  Injectable,
  type ExecutionIdentity,
  type ExecutionLease,
  type ExecutionTree,
} from "@agboss/core";
import type { Milliseconds } from "@agboss/core/units";

@Injectable({ deps: [LeaseTableService] })
export class TableExecutionLeaseRepository extends ExecutionLeaseRepository {
  constructor(private readonly leaseTableService: LeaseTableService) {
    super();
  }

  override acquire(
    tenantId: string,
    rootExecutionId: string,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    return this.leaseTableService.insertIfFree(tenantId, rootExecutionId, duration);
  }

  // #533: the time the lease has left, on the store's clock; undefined once it is over
  override renew(
    executionLease: ExecutionLease,
    duration: Milliseconds,
  ): Promise<Milliseconds | undefined> {
    return this.leaseTableService.extendIfHeld(executionLease, duration);
  }

  override release(executionLease: ExecutionLease): Promise<void> {
    return this.leaseTableService.deleteIfHeld(executionLease);
  }

  // #591: every execution id handed out, once, by the id alone — false for one any execution had
  override claimExecutionId(identity: ExecutionIdentity): Promise<boolean> {
    return this.leaseTableService.insertIdIfAbsent(identity);
  }

  // #520: the work under it is over — released for good, no acquire of the key gets it again
  override retire(executionLease: ExecutionLease): Promise<void> {
    return this.leaseTableService.markFinishedIfHeld(executionLease);
  }

  // #516: the holder waits for remote children — still its lease, refused to every other acquire;
  // the time it has left, not extended (undefined once it is not the caller's)
  override yield(executionLease: ExecutionLease): Promise<Milliseconds | undefined> {
    return this.leaseTableService.markYieldedIfHeld(executionLease);
  }

  // #516: the holder's lease again, at token + 1 (undefined once another took it over)
  override reclaim(
    executionLease: ExecutionLease,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    return this.leaseTableService.nextEpochIfHeld(executionLease, duration);
  }

  // #909: the tree's cancel mark, durable on the fencing backend, idempotent, changing no lease
  override requestCancel(tree: ExecutionTree): Promise<void> {
    return this.leaseTableService.insertCancelIfAbsent(tree);
  }

  // #1152: the same mark, read back from the tree's own row; the sweep ends a resting tree with it
  override isCancelRequested(tree: ExecutionTree): Promise<boolean> {
    return this.leaseTableService.selectCancelMark(tree);
  }

  override ping(): Promise<void> {
    return this.leaseTableService.selectOne(); // one round trip: what readiness calls (#300)
  }
}
````

Every store contract has `ping()` (#300): one fast round trip that resolves when the store answers
and rejects with why when it does not — `app.checkReadiness()` calls it under a `seconds(2)`
timeout, and a rejection or a timeout is that store's `Unhealthy` ([Health checks](Health-checks)).

### Writing your own store: the published contract suites (#481)

> **[Your own store](Your-own-store)** (#526) is the guide: what each contract must make atomic and
> why, recipes for SQL, MongoDB, Redis, DynamoDB and Cassandra, and `storeConformance` — one call
> that runs every contract a store set claims and refuses a set that leaves a fencing contract out.

Stores live outside the core (a PostgreSQL or a Redis one in a repository of its own), so the core
publishes the suites its own stores run: **`@agboss/core/testing/contracts`**, one function per
contract — `executionLeaseContract`, `executionRecordContract`, `executionTreeContract`,
`childExecutionQueueContract`, `pausedExecutionContract`, `executionHistoryContract`,
`costLedgerContract`, `rateLimitContract`, `meshRequestContract` and `checkpointSaverContract`. The
in-memory defaults and the SQLite implementations pass exactly these suites in the core's CI, so a
store that passes them behaves as they do — two-instance cases (an atomic lease takeover, fencing
epochs, the child queue's claim order, one of two concurrent transitions) included.

A **`ContractTarget<TStore>`** says how to build the store under test:

| Field               | What it does                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `name`              | in the suite's title: `lease contract (PostgreSQL)`                                                                          |
| `instance(context)` | builds one instance's store — called twice per case, two instances on one backing store; sync or async                       |
| `reset?()`          | before each case: an empty backing store (truncate, a new schema, a new file); a failing reset fails the case with its error |
| `close?(store)`     | after each case, per built store: close connections                                                                          |

The **`StoreInstanceContext`** it builds from is the suite's: `storeClock` (#533: the time the store decides
by — in most cases the suite's `VirtualClock` injected, one per case at `2026-01-05T09:00:00.000Z`,
shared by both instances, moved only by the case, `StoreTimeSource.Test`; in the cases of the
store's time as the authority the database's own, on real time, `StoreTimeSource.Database`), `clock`
(the instance's own clock: the same `VirtualClock`, or in those cases the real time skewed for the
second instance — a store that decides by it fails them), `instanceId` (`instance-1`,
`instance-2`: the holder of leases, the claimer of queued children) and `application` (the instance's
`ApplicationContext`). A case that needs one instance uses the first.

<!-- snippet-context
import { ExecutionLeaseRepository, type ApplicationContext, type StoreClock } from "@agboss/core";
declare class Pool { query(sql: string): Promise<void>; end(): Promise<void>; }
declare const pool: Pool;
declare const PostgresExecutionLeaseRepository: new (
  pool: Pool,
  clock: StoreClock,
  applicationContext: ApplicationContext,
) => ExecutionLeaseRepository;
-->

```ts
// tests/postgres-lease.contract.test.ts — in the store's own repository, run by vitest
import { executionLeaseContract } from "@agboss/core/testing/contracts";

executionLeaseContract({
  name: "PostgreSQL",
  instance: (context) => new PostgresExecutionLeaseRepository(pool, context.storeClock, context.application),
  reset: () => pool.query("TRUNCATE execution_leases"),
});
```

Each function registers `describe("<contract> contract (<name>)")` with one case per rule, named as
the core names them (`a tree's lease held by one instance is not given to the other`), and ends with
`ping() resolves on both instances`; a failure in the store's repository reads the same as in the
core. The suites test the store, not the framework over it: the cases that run a whole application
(`testWith`) stay in the core's own tests. `@agboss/core/testing` does not re-export them, so a
project's ordinary tests never load them ([ADR-0024](ADR-0024-Published-store-contract-suites)).

#### On the public surface alone (#511)

What `@agboss/postgres` needed and the core now gives every store outside it:

- **Its round trips finish inside `advance`**: each case's stores are wrapped so every call that
  returns a promise is tracked on the case's `VirtualClock` (`clock.track`, [Testing](Testing)) — the
  framework's lease holder renewing through the store included. No wait of the store's own around
  `advance` is needed.
- **LangGraph's savers pass as they are**: `checkpointSaverContract` passes `put` the versions of the
  channels it changed, as LangGraph does, so a saver that writes a value only for the versions it is
  given (LangGraph's `PostgresSaver`, blobs by channel and version) passes without a wrapper writing
  every channel; the core runs the suite on LangGraph's `MemorySaver` and on such a saver.
- **Every type a contract names is exported** by the root entry or `@agboss/core/stores` (#890: the
  store-implementer entry, which re-exports the contracts and every type they name, and alone has
  the rows at a store's boundary and the store helpers) — `Turn`, `NewTurn`, `TurnOutcome`,
  `Summary`, `NewSummary`, `ExecutionData`, `CostReport`, `Usd`,
  `Milliseconds`, … — never derived with `Parameters` / `ReturnType`; a test of the core fails when a
  contract's member names one that is not. A ledger sums the entries `saveAll` hands it with the
  core's own **`totalCost(entries)`** (#521, a `Usd`), never a copy of it, over (each of
  `@agboss/core/stores`)
  **`unrecordedEntriesOf(entries, isNew)`** (#727, #817): each entry whose id it inserts in the same
  transaction (`isNew(ledgerId, madeAt: Date)` answers whether the insert added it) — an entry
  counts once —, after **`assertLedgerEntries(entries)`** refused anything but a `LedgerEntry` and
  **`expiredEntriesOf(entries, prunedBefore, isHeld)`** named the entries made before its mark that
  it does not hold (#771).
- **Any text comes back as it was handed over (#521)** — a NUL character (U+0000) included, which a
  model's or a tool's answer may hold: each suite of a contract that keeps text or JSON (records and
  summaries, history, paused executions, the tree, the child queue, the audit log, mesh requests,
  fenced effects, outbound calls, checkpoints) has a case `#521 AC4: … with a NUL character (U+0000)
reads back unchanged`. PostgreSQL's `jsonb` and `text` reject U+0000: keep framework JSON as
  `text` holding JSON (where U+0000 is the escape `\u0000`), and free text as JSON text too. The
  core's SQLite record store does so for a task, an answer, a stop reason and a summary
  (`node:sqlite` reads a TEXT value only up to a NUL), migration 14 rewriting an older file's rows.
- **Its mesh tests sign as a peer with `signedMeshEnvelope`** (`@agboss/core/testing`, #521,
  [A2A](A2A#trusted-peers--signed-envelopes-398-pr-2)) — the real client's header, never a JWS built
  by hand.
- **Its connection reads its settings from the application's storage driver**, nothing else (#1321): a
  store package brings a driver made with `defineStorageDriver` (`@agboss/core/stores`), whose options
  hold `env(…)` / `secret(…)` references read once when the application starts — `PostgresDriver({ url:
secret("DATABASE_URL") })` — and the stores it creates, with a connection of their own. The store
  classes declare their backend (`static store = { backend }`); a store listed in `providers` beside
  `storage` is `[storage.providers-conflict]`, and with no storage a store that needs its connection fails
  the start naming the missing `@DatabaseStorage`.

## Testing several instances

> **Real processes.** What holds when real pods on one database are stopped, killed, frozen or cut off
> — one owner per tree, every child and charge once, no undo on a hand-over — is proven by the
> fault suite (#484): [Guarantees across processes](Guarantees-across-processes).

`testWith(App, { instances: 2 })` runs two application instances in one test — `apps[0]` (= `app`)
and `apps[1]`, each with its own container and instance id — over one set of stores and one clock
(`clock`, shared). With the in-memory defaults the instances share their rows, so the framework's
own implementations are tested across instances. A test runs on those whatever the application lists
([Stores in a test](Testing#stores-in-a-test)); with `storage: "listed"` it runs on the listed ones (against
Testcontainers, or with their injected client replaced by `mockService(…)`).

**Settings of one instance** (#831): `instances` also takes a list, one entry per instance —
`instances: [{ role: ExecutionRole.Api }, { role: ExecutionRole.Worker, clockSkew: ClockSkew.ahead(seconds(300)) }]`
(`role`, `clockSkew`, `meterProvider`, each optional). `instances[i]` is `apps[i]`'s, whichever instance the test
starts first. Instance ids are given in the order they start. The first one to start creates the shared in-memory stores, and
its clock dates their records: start an instance without a `clockSkew` first. `recoverApp()` starts `apps[0]` again, with `instances[0]`.

**With `storage: "listed"`, SQLite stores are shared only through a file** (#458). Each instance opens its own connection
([above](#sqlite--several-instances-on-one-machine)), and SQLite's `:memory:` is one database per connection: with
`SqliteDriver.inMemory()` or `:memory:` the two instances of
`testWith(App, { instances: 2, storage: "listed" })` each get an empty database of their own, and a pause made on
`app` is not found on `apps[1]`. Such a test runs on a storage whose path is
a file, a fresh one per test, as flow-patterns' `instancesFilePerTest()` does — it sets the variable the
storage's driver reads (`SqliteDriver({ path: env("AGBOSS_SQLITE_PATH") })`) before each test:

```ts no-check: the project's own storage reads AGBOSS_SQLITE_PATH (see Environments)
beforeEach(() => {
  process.env.AGBOSS_SQLITE_PATH = join(mkdtempSync(join(tmpdir(), "app-instances-")), "stores.sqlite");
});

const test = testWith(App, { instances: 2, storage: "listed" });
```

```ts no-check: the application and its workflow are a project's own (see Testing)
const test = testWith(LeaseApplication, { instances: 2 });

test("a pause made on one instance is resumed on the other", async ({ app, apps, mockModel }) => {
  mockModel(ClerkAgent).thenReturn(callTool(ChargeTool, { amount: "10" }), replyWith("Charged."));
  const paused = await app.execute(OrderWorkflowStart, { text: "charge" });

  const pauseId = paused.pending[0]?.pauseId ?? ""; // a ThreadOwner pause lists its id
  const resumed = await apps[1].resume({ pauseId, decision: { approved: true } });

  expect(resumed.output).toEqual({ text: "Charged." });
});

test("a holder frozen past the lease loses it", async ({ clock }) => {
  // … one instance moves the tree, the other waits for it …
  await clock.advance(seconds(31)); // the time jumps: the waiting instance takes the lease first
});
```

Recovery is tested the same way: kill one instance (a lease store of the test's own whose
`renew` answers `false` and whose `acquire` gives nothing for that instance — a crashed process, as
the store sees it), `await clock.advance(seconds(31))`, and the other instance's sweep continues the
tree; or `await app.close({ timeout })` with an execution still running, and the other instance
continues it at its next sweep.

**A zombie writer** (#471). The `leases` fixture freezes one instance's lease while its step code
runs on: `leases.freeze(apps[0])` holds that instance's lease store calls (taking, renewing,
releasing — around `ExecutionLeaseRepository`, whichever implementation is listed) and its lease
timers (the background renewal and the local expiry, on the shared `VirtualClock`);
`leases.thaw(apps[0])` lets them go, the held timers firing at once, as after `SIGCONT`. With a
step frozen after `fence.assertHeld()` and before its write (inside the window), `await
clock.advance(seconds(31))` twice lets `apps[1]`'s sweep take the tree over under token 2 and write;
the woken step's token-1 write is refused and its call rejects with `ExecutionError.Fenced`. A frozen
instance is resumed at the end of its test.

The idempotent write is tested the same way (#500): a step frozen **before** its
`runOnce` is refused once `apps[1]` took the tree over — whether `apps[1]` wrote first or
is frozen before its own effect; a step frozen **after** it (a crash before the checkpoint) lets
`apps[1]` replay the stored result, the write made once. Unit runners give the store their held
lease (`fence: { token }`; `isLost` or a clock past `trustedUntil` refuses).

`clock` is the test's `VirtualClock` — one for all the instances of the test, the `Clock` every one
of them reads ([Testing → The clock](Testing#the-clock)). `await clock.advance(d)` lets the work
already started reach its next wait, moves the time, then wakes every wait that is due in time
order (lease renewals, a resume waiting for a lease, the recovery sweep) — a jump longer than the
lease is a holder frozen for that long.

## Probes of an instance (#300)

Each instance answers its orchestrator's probes through `app.checkLiveness()` and
`app.checkReadiness()` — the project's server maps them to its endpoints ([Health checks](Health-checks)).
Liveness does no I/O: an instance that is stopping (`app.close()`, SIGTERM) is `Unhealthy`
(`stopping`) so the orchestrator stops sending it traffic while it drains, and a recovery loop whose
last sweep ended more than three sweep intervals (90 s) ago is `Unhealthy` (`stuck: …`) — a store it
waits on that never answers. Readiness adds one `ping()` per storage component and the circuit breakers of the
model providers as `RateLimitRepository` keeps them for every instance: an open breaker makes every
instance `Degraded` at once (it still serves; calls go to the fallback or fail fast), never
`Unhealthy`. An instance that caps its steps ([below](#an-instances-cap-on-steps-332)) reports
`isBusy: true` (and `isReady: false`) while every step slot is busy; its `status` stays what its
components say.

## An instance's cap on steps (#332)

One instance has finite memory and CPU: a burst of `app.execute` calls across tenants, or trees that
fan out into many parallel agents on the same pod, would otherwise all run in it at once.
`@Application({ executionLimits: { maxConcurrentSteps } })` caps how many **agent, router and action steps** — each
branch of a parallel launch is one — this instance runs at once, over every tree and every tenant:

<!-- snippet-context
import { Application } from "@agboss/core";
export class DeskWorkflow {}
export class ApplicationDailyBudget {}
export class TenantDailyBudget {}
export class ExecutionBudget {}
-->

```ts
@Application({
  name: "desk-application",
  version: "1.0.0",
  workflows: [DeskWorkflow],
  budgets: [ApplicationDailyBudget, TenantDailyBudget, ExecutionBudget],
  executionLimits: { maxConcurrentSteps: 32 }, // this instance's agent, router and action steps at work at once
})
export class DeskApplication {}
```

- A whole number from 1 (`[limits.max-concurrent-steps-invalid]` at assembly: 0, -1 and 2.5 fail);
  **unset → no cap** — nothing changes for an application that does not set it.
- A step takes its tree's slot ([`maxConcurrency`](FinOps#concurrency-of-a-tree-264)), then
  one of the instance's, with the same claim; both are released when the step ends, fails or
  pauses. A start, a finish, a join and a child workflow's node take none.
- A step without a free slot **waits** — never an error — in the same order as the tree's queue: a
  step that closes a branch (right after its child, or its children's join) first, then the
  deepest execution, every 10 s of waiting counted as one level deeper (`AGING_STEP`, on the
  `Clock`); a new root's first step is depth 1, so it comes last. A waiter whose execution is
  cancelled, or whose launch fails fast, leaves the queue. A quorum's `deadline` excludes the
  time its branches wait for either slot.
- A step waiting in a model provider's rate-limit queue (#266) **keeps** its slot.
- No deadlock: a launch's slot comes before the tree's, the tree's before the instance's, and a
  step holding an instance slot needs nothing else to end. The one exception is your own: a tool
  that calls `app.execute` on the same instance while its step holds a slot needs a slot of its own.
- At `app.close()` the waiting steps wait with the running ones until a grace before the end of the
  shutdown timeout (#367 S3), then are interrupted like them (`ApplicationStoppingError`, the record stays `running`, the lease released
  at once) and another instance [recovers](#recovery) the tree.
- **Recovery** on a full instance: its sweep starts at most as many recoveries per look as it has
  free step slots — none when it is full — so the orphans go to an idle instance. A look cut short
  that way goes on where it stopped the next time, so every `running` root is reached in turn.
- **Children on any instance** are claimed while the instance has room: its free slots, less one
  for each child it claimed that holds no slot at the moment (before its first step, between two)
  — a child at work is counted once, by the slot it holds (#767). An instance of 32 free slots
  keeps 32 children at work while the queue has more. A child that only waits for its own children is not counted: it works
  no step, and one of those may need the room. An instance claims at most as many children of one depth as it has slots, waiting ones
  included, and leaves the next to other instances: each has a lease to renew. The deepest child is claimed first, so one instance alone
  finishes them all; while it is full at one depth and has more of that depth in the queue, it does not reach children nearer the root.
- **An `IsolatedWorker` child's process** holds a slot while it works and none while it only waits for its own children, so a chain of
  children longer than the slots ends on one instance. When its wait is over it takes the next free slot, before any new process, and starts its
  next step only then: never more processes work than there are slots. An instance has at most as many processes at one depth of
  the trees as it has slots, waiting ones included: size its memory for that times the depth of your trees.
- **Readiness**: a full instance reports `isBusy: true` on its `HealthReport` (and `isReady: false`,
  `isAlive` unchanged) until a slot frees — `status` stays what its components say, so a `Degraded`
  one is never hidden by a full queue. A load balancer that reads `isReady` sends new requests to
  the other instances.
- `agboss describe` prints `maxConcurrentSteps 32 (set)` (or `none (not set)`); `describe --json` has
  `application.maxConcurrentSteps` (`null` when unset).
- The slots are in-process (one `StepSlots` per `createApp`); they are not shared through a store —
  each instance caps itself.
- **Metrics** (#485): `agboss.instance.step_slots.busy` / `.free` / `.limit` and
  `agboss.instance.steps.waiting` publish these slots through the app's OpenTelemetry meter, and
  `agboss.cluster.children.queued` the work queued for them — [Metrics](Metrics).

## Children on any instance (#333)

A whole execution tree normally runs on the instance that holds its lease. A child launched with
`placement: ChildPlacement.AnyWorker` ([Workflow as a step](Workflow-as-a-step#on-any-instance-333-pr-2))
may run on **any** instance instead, through the application's `ChildExecutionQueueRepository`
(#333 PR 2):

1. The parent's node saves the child to the queue — `saveIfAbsent`, keyed by `(tenantId,
executionId)`, its row `Queued` with what a worker needs to run it (its first state, its own
   thread, its parents as plain data, serialized with the checkpointer's `serde`) — and waits inside
   its step on that row: woken at once when the child ends in the same process, else reading the row
   every second on the `Clock`. While waiting, the parent yields its lease in
   `ExecutionLeaseRepository` and reclaims it before continuing (#333 PR 4, S9) — yielded, not
   released: other instances see the tree held ([#516](#a-parent-waiting-for-remote-children-516)).
2. Every instance whose workflows launch such a child claims queued rows while it has a free step
   slot ([#332](#an-instances-cap-on-steps-332); no cap → always): at once when a child is queued in
   its own process or when the store's watch wakes it (#777, [below](#woken-by-the-store-777)), and
   at every sweep (30 s), which claims whatever a lost wake-up left queued.
   `claimFirstByStatusQueuedOrderByDepthDesc` takes the deepest child first, then the longest
   waiting, and marks it `Running` with its `instanceId` — atomically (`BEGIN IMMEDIATE` on SQLite),
   so of two instances exactly one gets it.
3. The claiming instance holds a 30 s lease in `ExecutionLeaseRepository` under
   `(tenantId, childExecutionId)`, runs the child as a root graph on its own thread (ADR-0022) on
   the same checkpointer, then `completeByTenantIdAndExecutionId` marks the row `Answered`,
   `Paused` (when the child rests at a pause) or `Failed` (the names, codes and messages of its
   error chain). When the row is `Paused`, the parent's node interrupts with a `remote: true`
   waiting marker so the pause appears in `result.pending`, and on `app.resume` forwards the child's
   resume map through the queue so any instance continues it (#333 PR 4). On a worker crash or a
   graceful stop past `shutdownTimeout` (S7), the row stays `Running`, and once the child's lease is
   free a live worker reclaims only that child and continues it from its last checkpoint. The
   reclaiming worker takes the lease, queues the child again and keeps the lease only for its own
   next claim of it, in the same look; a child that look does not start (claimed elsewhere, or a
   claim whose answer was lost) gets its lease back (#720), so a lease is never renewed with no pass
   behind it — `s16-claim-answer-lost` ([Guarantees across processes](Guarantees-across-processes)). An
   `Answered` or `Failed` child's lease is **finished**, not released
   ([below](#finished-work-is-never-taken-over-520)); a `Paused` one's is released, for its resume.
   Before the first step the worker reads the marks of the tree, once (#1882). On a tree that is paused by `app.pause`, held by
   the framework, cancelled or stopped it starts nothing: the row stays `Running` and the lease is released. The waiting parent
   reads the same mark and ends or parks the tree; an `AfterStep` pause or stop ends its wait as soon as nobody runs the child.
   Once the tree goes on, the parent has a worker take the child. Marks that cannot be read start nothing either.
4. While it runs, the worker looks every 10 s whether the tree still waits for it: a cancel request
   ([Cancelling from any instance](#cancelling-from-any-instance)) or the tree's end — its root's end
   removes its rows (`deleteAllByTenantIdAndRootExecutionId`) — aborts it.

Name a durable `@DatabaseStorage` (its queue is the table `child_execution_queue`) or your own store `extends
ChildExecutionQueueRepository`; on the in-memory in-memory queue only the instances of one process
(a test's) share it — `[application.in-memory-child-queue]`. The queue, the checkpointer, the
ledger, the leases, the paused executions and `RateLimitRepository` must be shared for a child to
run elsewhere. For a tree that can launch on any instance (#333 PR 3, S8), `maxConcurrency`
is held as leases in `RateLimitRepository` (`tree:<tenantId>:<rootExecutionId>` and
`:subtree:<executionId>`, renewed while held, polled on the `Clock`), depth and the root's budgets
are checked where the child runs, and each spend reaches the root's counters the moment it is made
(#727), the child queued only once its parent's spend is there (#732).

### Woken by the store (#777)

Without a wake-up from the store, an instance sees a child queued in another process only at its
next sweep: a pod that has just scaled out, or one whose last look found the queue empty, idles up
to 30 s while children wait. A store that can be woken implements the optional
`watchQueued(onQueued)` of `ChildExecutionQueueRepository`, which answers a
`ChildExecutionQueueWatch` (`close()`):

- Each instance opens one watch when its claimers start, before the sweep's first look; one that
  rejects is warned (`child-queue.watch-failed`) and opened again at the next sweep. It is closed at
  `app.close()`.
- `onQueued` is a **hint**: it names no child. The woken instance claims as usual — only when it has
  room (a wake-up with every slot busy asks the store nothing), atomically, the deepest first — and
  of several instances woken by one child, one gets it.
- **A lost wake-up never loses work.** A dropped connection, a notification never delivered, a watch
  that did not open: the child stays `Queued` and the next sweep (every 30 s) claims it. A watch
  whose connection comes back calls `onQueued` once, for a child queued while it was down.
- **No load on an empty queue**: a watch waits on the store's own push; nothing is polled — except on SQLite,
  which has no push: its watch reads one counter of the file at a fixed period (below).

| Store                                                       | Wake-up                                                                                                                                                                                   |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| in-memory                                                   | none: a child queued in the same process wakes its claimers at once (an in-process hint), any other at the sweep                                                                          |
| SQLite (#1555)                                              | a poll of the file's `PRAGMA data_version` every 100 ms (`QUEUE_WATCH_EVERY`): a child queued — or queued again — by another process wakes the claimers within a period, not at the sweep |
| PostgreSQL ([Running on PostgreSQL](Running-on-PostgreSQL)) | `LISTEN` / `NOTIFY`: the save that queues a child notifies in its own statement, delivered at commit; one listening connection per instance                                               |
| MongoDB ([MongoDB](MongoDB))                                | a change stream on the queue's collection (the replica set the stores require anyway): a document that becomes `queued`                                                                   |

The contract suite (`childExecutionQueueContract`) checks a store's watch when it has one: a child
queued — or queued again — on another instance wakes it, and it is claimed on the wake-up.

**How SQLite's watch works (#1555).** SQLite keeps for each connection a counter, `data_version`, that
moves when _another_ connection — another process, or another connection of the same one — commits. The
watch reads it every 100 ms on the host's clock (a clock a test drives by hand has no say in when another
process commits, as in the lock wait) and, only when it moved and a `Queued` row exists, calls `onQueued`.
It reads the counter _before_ the queue and remembers it only after the queue was read, so a commit
after the read moves the counter again at the next look, and a look that failed — the file locked longer
than the lock wait, a closing connection — is made again: a missed wake-up delays a child, never loses
it, and the sweep (30 s) claims it whatever the watch does. An idle file costs one read per period, in
one process each; nothing is written, and a watch does not keep the process alive. Commits of the
watching connection itself do not move its counter: the child a process queues itself wakes its own
claimers through the in-process hint, as before. An in-memory database (`SqliteDriver.inMemory()`) has one
connection and nobody to wake it: no poll.

### Finished work is never taken over (#520)

An instance that froze (a GC pause, `SIGSTOP`, a stalled network) may wake up holding a decision it
made before: a worker that read a child's queue row `Running` and asked for its lease, a recovery
sweep that listed a root still `running`. By then another instance may have finished that work.
Before #520 the waking instance took the lease that had meanwhile been released — a `RemoteChild`
or `Recovered` row in the [audit log](#the-audit-log-501) for work that was over — and a child's
worker even kept that lease, renewed, until its instance stopped. Now:

- **A finished child's lease is never given again.** The worker that ends a child `Answered` or
  `Failed` gives its lease up with `ExecutionLeaseRepository.retire`, after it completed the queue
  row: a release for good — every later `acquire` of `(tenantId, childExecutionId)` is refused, by
  any instance, at any time. The refusal is the lease store's own atomic step, so a worker frozen
  right at its `acquire` gets nothing however long it slept. A `Paused` child's lease is released
  as before: `app.resume` runs it again.
- **A take looks at its work before and after the store.** A worker's claim or reclaim of a child
  reads the child's queue row — still the claim it took or wants to take over? — and the sweep's
  takes of a root (to continue it, to end its cancel request or its undo) read the root's record —
  still `running`? —, once before `acquire` and again once the store gave the lease. Over before →
  no lease asked for; over after → the lease goes back at once (released, not left to expire). In
  both cases no `Takeover` row and no `onExecutionLeaseTakeover`. A read that fails counts as not
  over: the take goes on as before.
- A worker's claim whose lease was not free puts the child back in the queue only while its row is
  still that claim — never a child another worker ended or paused, nor one whose tree ended.

A root's lease is released, never finished: `app.resume` of a pause the holder already took waits
for that lease and then returns the tree's current output.

## Roles and the root queue (#1614)

By default every instance does everything. `createApp(App, { role })` (`app.role`) gives an instance one of four **execution roles**
([ADR-0045](ADR-0045-Execution-roles-and-durable-root-queue)) — an option of the instance, never of the build: the same attested artifact runs in every
tier, and `configHash`, the resume snapshot and `buildId` do not change.

|                                                        | `ExecutionRole.All` (default) | `Ingress`                                                   | `Api`               | `Worker` |
| ------------------------------------------------------ | ----------------------------- | ----------------------------------------------------------- | ------------------- | -------- |
| `app.execute`, `app.resume`, `app.unpause`             | yes                           | `ExecutionError.RoleForbidden` (`execution.role-forbidden`) | yes                 | yes      |
| `app.enqueue`, `app.enqueueResume`                     | yes                           | yes                                                         | yes                 | yes      |
| `cancel`, `stop`, `pause`, `steer`, `eraseData`, reads | yes                           | yes, no lease taken                                         | yes                 | yes      |
| recovery sweep, pause timers, child and root claims    | yes                           | none                                                        | none                | yes      |
| liveness row in `agboss_build_instances`               | worker                        | none                                                        | beats, not a worker | worker   |

- **Ingress** is for a front with no CPU outside a request (Lambda, Cloud Run with request-based billing, a webhook gateway): it starts no
  loop, holds no lease and writes no liveness row, and `checkLiveness()` is `Healthy` without `recovery-loop` and `pause-timers`.
- **Api** serves foreground `execute` and `resume` (renewing only its own leases) and `enqueue`, and runs no background claim, sweep or
  timer, so queue claims never take its step slots. A queued child it waits for whose worker is lost it puts back in the queue, for a worker
  to finish; it runs none itself. It beats `isWorker = false`: a fleet of API pods alone is never taken for workers that can
  continue a resting checkpoint.
- **Worker** claims queued children, then queued roots, runs the sweep and the pause timers. It scales out and to zero on queued work.

`app.enqueue(Start, input, options)` accepts a root and answers at once, with no lease and no step in the process:

```ts no-check: the application and its start are not written out on this page
const queued = await app.enqueue(OrderWorkflowStart, { orderId: "7" }, { idempotencyKey: "webhook:evt_81" });
// { executionId, threadId, tenantId, workflow, start, status: "queued", queuedAt, deduplicated: false }
```

It checks the input, the callers, the thread's owner and the budgets' `maxSpend()` as `execute` does, offloads inline files over the cap, writes the
root into the `RootExecutionQueueRepository` (`@DatabaseStorage`: `InMemoryRootExecutionQueueRepository`, `SqliteRootExecutionQueueRepository`; the
contract suite `rootExecutionQueueContract` is in `@agboss/core/testing/contracts`), and the thread's first record in the status `queued`. With
`piiSecret` the payload is sealed for exactly its row. A worker claims it (woken by the store's push, else at the next sweep), takes the tree
lease at token 1, moves the record `queued → running`, emits `onExecutionStart` and runs it — once, even when two workers race or one dies
between the claim and the start (its row is requeued after the lease). Queued children are always claimed before queued roots, so a parent
waiting for `AnyWorker` children never deadlocks behind roots.

- **A business key** (`idempotencyKey`, `idempotencyTtl`, default 24 h, or `Ttl.Forever`): a retry of the same input under the same
  `(tenant, key)` answers the first root's ids with `deduplicated: true` and **its status as it is now** (`cancelled` after a cancel, `running`,
  `answered` …) — it never queues a second root, reopens a cancelled one or leaves its uploaded files behind. Another input is
  `IdempotencyError.KeyConflict`; so is a key reused by another owner or on another named thread. It needs `idempotencySecret` (#825).
- **When `app.enqueue` rejects.** With an `idempotencyKey` a rejection does not mean that nothing was queued: a failure after the root
  was saved leaves a root that runs. Retry under the same key until the call is answered — it answers that root, never a second one —
  or cancel it by the `threadId` you named. `ExecutionError.ThreadOwnerMismatch` and `ExecutionError.UnknownThread` (the id is a
  thread you may not use: another owner's, or another workflow's) are final: that root never runs, and its key is free for a retry
  on another thread. Without a key a rejection means that nothing runs, except for `StoreError.OutcomeUnknown` and
  `StoreError.CallTimeout`: the root is marked cancelled unless it was accepted (`details.wasAccepted`), but one whose save landed
  late and that a worker started before the mark was written runs beside your retry. Use a key where a second run costs. The other
  exception is a refusal with `details.wasAccepted`, with a key or without: the call stood still for so long that its root was
  accepted and may have run. `ExecutionError.AlreadyTerminal` knows that the root has ended and is no longer kept, or that a
  cancel withdrew it while the answer to its save was lost; `StoreError.OutcomeUnknown` does not know what became of it. Do not simply repeat either.
  With a key, the key stays used: while it is kept (`idempotencyTtl`), a call under it is answered that same root with its status
  (`cancelled` after a cancel) and starts nothing, so a new execution needs a new key. Without a key, every call is a new execution
  and nothing tells it from the first: make one only when you know that a cancel withdrew the root, or when a second run is harmless.
- **`app.enqueueResume(request, options)`** records an answer to a pause (the permission check, the reply interpreter, the atomic
  `Pending → Resolved`); a worker continues the tree. It is what a channel webhook calls on an `Ingress` instance. The answer stands once the call resolves.
  An instance that recorded the answer and also runs the background (`All`, `Worker`) continues that tree at once, in process, under its
  lease and within its free step slots; one whose lease is held is looked at again a second later, then left to the sweep, and one that
  finds no slot is continued when a slot comes free. An answer recorded on an `Ingress` or `Api` instance is continued at once by a worker where the store tells the workers
  ([below](#an-answer-wakes-a-worker-1614)); on a store that does not, at a worker's next sweep, up to 30 s: let an `All` instance
  take the clicks where that is too long.
- **Cancelling a queued root** (`app.cancel`, `app.stop`) withdraws its row and ends its record `cancelled` before any worker claims it; a root a
  worker claimed but did not start ends cancelled with no step. `app.eraseData` stops new `enqueue` calls of its scope at once and cancels
  the queued roots of it; the rows' payloads are tombstoned or deleted ([the data map](Your-own-store)).
- **Pausing a queued root** (`app.pause`, #1890) parks its row: no worker claims it, it asks for no worker, and it answers
  `{ state: "paused" }`. `pausing` means that a worker had just claimed it: that worker parks it before its first step, or, when the
  root began meanwhile, freezes it at the next step boundary. `app.unpause` queues it again in its first place and answers at once with
  `{ status: "queued", executionId, threadId, tenantId, queuedAt }`, so read `status` before you use the other fields. It does not
  wait for a worker to start the root; only a worker that is parking it at that moment is waited for. A cancel, a stop and an erasure take a paused root as a queued one, its business key and its schedule's
  slot stay taken, and retention does not remove it. An `app.unpause` that died half way leaves
  the root queued and still paused: it asks for a worker, which parks it again, and a repeat of the call starts it.
- **Whose queued roots a cancel reaches.** The caller's own: of its owner (or, with none, those of no owner) and of the thread's workflow.
  Two owners may queue under one thread id before the thread is there; neither reaches the other's root. An operator's `anyOwner`
  reaches every owner's of the workflow. While there is no thread, a caller with no root under the id gets
  `ExecutionError.UnknownThread`, whether or not somebody else has one.
- **Builds.** A worker claims a root only when its own build may start it (the gate of [ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)).
- **A2A.** On an `Ingress` instance `a2aHttpListener` queues each `A2AReply.Task` skill's task under the task's id and a follow-up through
  `enqueueResume`; a skill with `A2AReply.Message` is refused when the listener is created (`[a2a.message-skill-on-ingress]`).
- **A canary worker** (`createApp(App, { canary: true })` or `AGBOSS_CANARY=true`, #1665) claims only the roots pinned to its own build and
  its sweep continues only the trees its build stamped last; the stable workers take none of them.
- **Metrics.** `agboss.cluster.roots.queued`, `agboss.cluster.roots.paused` and `agboss.cluster.roots.oldest_queued.age` ([Metrics](Metrics)).
- **Tenants.** What a worker claims first between tenants, and the cap on what one runs: [Fair claiming between tenants](#fair-claiming-between-tenants-1616).
- **The CLI.** `agboss run --enqueue` queues and exits; `agboss dev --role worker` runs a worker on the project's stores ([CLI](CLI)).

### An answer wakes a worker (#1614)

A person presses a button, an `Ingress` instance records the answer, and a worker in another process has to continue the tree. A store
that can push implements the optional `watchAnswered(onAnswered, onBroken?)` of `PausedExecutionRepository`:

- **Only an answer for the workers is told**: the one `app.enqueueResume` records. `app.resume` continues the tree itself, and so
  does what records a channel's decision at once, a poll's answer or an expiry.
- **The signal is the tenant's id and the root execution's id, nothing else**: never the pause's id, which is the right to answer it,
  nor the answer or who gave it. It is sent after the write that records the answer committed, and a signal that cannot be sent never fails the answer.
- **Every worker hears it, one continues the tree.** A worker that has a free step slot waits a random moment, up to 100 ms, reads the
  root's record and tries for its lease; the checkpoint is loaded only by the one that gets it. One that found the lease held looks once
  more a second later and then leaves the tree to its holder and the sweep. An instance continues an answer it recorded itself without
  the wait, and once.
- **A burst costs what the pool can start.** A worker with no free step slot reads nothing: it keeps the trees, up to 1,000 (the sweep has the rest), and takes the
  next one as soon as an execution it continued ends, or within a second when another step frees a slot. So a burst larger than the slots
  drains as fast as the executions end, with no sweep between. An execution that only waits for remote children
  leaves its room to the next answer. A worker tries for at most
  `@Application({ executionLimits: { maxAnswerTakes } })` trees at once, 10 unless you set it (`[limits.max-answer-takes-invalid]`): this
  bounds the tries, not the executions, and it is the only bound without `maxConcurrentSteps`. On a pool with no step limit every worker
  still tries for every tree once or twice, so set `maxConcurrentSteps` on a large pool. Counted for 20 workers and 100 answers at once,
  each continued for 2 s, on a test's clock:

  | Each worker | All continued after | Records read | Leases tried for | Tried for at once by one worker |
  | --- | --- | --- | --- | --- |
  | `maxConcurrentSteps: 3` | 4.0 s, no sweep | 2,580 | 1,300 | 3 at most |
  | no step limit | 2.0 s | 3,900 | 3,900 | 2; never more than `maxAnswerTakes` |

- **A build that may not continue the tree** leaves it to one that may (`recovery.incompatible`).
- An instance that runs the background (`All`, `Worker`) opens one watch at its start, before its first
  sweep, and closes it at `app.close()`. A signal that
  arrives while it stops starts nothing there.
- **The sweep stays the floor.** A watch that does not open is warned of (`answers.watch-failed`) and opened again 30 s later; one that
  breaks is warned of too and opened again by its store. An answer recorded meanwhile is continued at the next sweep.

| Store | An answer recorded on another instance |
| --- | --- |
| in-memory | told, and continued within 100 ms (the instances of one `testWith`: advance its clock) |
| SQLite | not told: at a worker's next sweep, every 30 s. Its file watch says only that something changed. An `All` instance continues its own answers at once |
| a store of your own | told when it implements `watchAnswered` ([Your own store](Your-own-store#an-answer-that-wakes-the-workers-1614)), else up to 30 s |

## Fair claiming between tenants (#1616)

One tenant that queues 10,000 roots must not keep every worker slot of the cluster for hours while a tenant that came later waits behind
the backlog. `@Application({ queueFairness })` ([Configuration](Configuration)) changes the order the workers claim the durable queues in —
queued roots (`app.enqueue`, `@Schedule`) and `AnyWorker` children — and caps what one tenant runs:

```ts no-check: the application is not written out on this page
@Application({
  tenantContext: PlanTenantContext,
  executionLimits: { maxConcurrentSteps: 4 },
  queueFairness: {
    balancing: QueueBalancingStrategy.TenantRoundRobin, // the default when `tenantContext` is declared, else `Fifo`
    maxConcurrentPerTenant: 2,           // a tenant's roots + children at work, over the whole cluster
    maxConcurrentPerTenantOnInstance: 1, // the same on one instance, at most `maxConcurrentSteps`
    lookAgainAfter: seconds(5),          // the default: how soon a place freed by another process is found
  },
})
class Orders {}
```

- **Order.** A claim takes the deepest child first, then the tenant the strategy serves, then the longest waiting. `TenantRoundRobin`
  serves the waiting tenants in turn; `TenantWeighted` in proportion to `TenantContext.weight` — a whole number from 1 to 1000, 1 when none
  is given, as it was when the row was queued — so a tenant of weight 3 gets three claims to the weight-1 tenant's one;
  `TenantLeastInFlight` serves the tenant with the fewest runs at work first, then in turn; `Fifo` is the order of 0.1.3 and keeps no
  state.
- **Whose turn it is** is a virtual time, never the clock, so the order is the same for claims a millisecond or an hour apart. Each tenant has
  one in the root queue and one at each depth of the child queue, and each of these keeps a system time `V` that every claim moves on. A claim
  starts at `start = GREATEST(virtual_time, V)` and leaves its tenant at `start + 1 000 000` (`TenantWeighted`: divided by the weight). A tenant
  that was idle comes back at `V`: it has no credit to burst with, and one that had the queue to itself owes nothing for it. A claim that is put
  back — another worker holds the lease — gives its charge back. New tenants that keep arriving starve none that waits, except under
  `TenantLeastInFlight`, where a tenant with a run at work comes after every tenant with none.
- **How long a tenant can wait.** Under `TenantRoundRobin` and `TenantWeighted` a waiting tenant with room under its cap is served within
  `N + 1` rounds and two claims: `N` the tenants whose rows were already older when it began to wait, a round as many claims as tenants wait
  (by weight: the sum of their weights divided by its own). Tenants that come later are not in `N`. From 128 waiting tenants on the SQLite
  queues do not count them at each claim: after very many left together one can wait longer than that, once, by one claim for each 64 of them, 157
  after 10 000 ([ADR-0045](ADR-0045-Execution-roles-and-durable-root-queue)). The bound does not hold for `IsolatedWorker` children: their
  processes are started in the tenants' turns, but each claims its child when it comes up.
- **Roots and children have turns of their own.** What a tenant's children were served changes nothing about its roots' turn, so a tenant with
  both waiting has a share of each; `maxConcurrentPerTenant` bounds the two together.
- **One atomic step.** The store orders, filters and charges in the same atomic claim as the build's gate ([ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)):
  a row skipped because its build cannot start it never charges its tenant or takes one of its places.
- **What a cap counts: the tenant's runs at work**, roots and children together, read from the store at each claim, never a counter. A run is
  not at work, and holds no place, while it only waits for its remote children, once its worker's lease ran out (30 s after a `SIGKILL`),
  or while its tree is under a hold of the framework. So a run nobody can continue, such as one of a build that is gone, blocks nothing.
- **Children are capped like roots.** A root that fans out to 100 `AnyWorker` children under a cap of 2 runs two of them at a time; the
  other slots of the cluster take other tenants' roots and children. A root waits only for children that may run now, never for those a
  cap holds. Without a cap every queued child goes before any root, so one tenant's fan-out delays the roots of all: set one to prevent it.
- **A cap never deadlocks a tree**, at any cap and depth: a parent that waits leaves its place to its child. When its children ended it goes
  on at once, without a new claim, so for a moment a tenant may have more at work than its cap: as many more as it has parents that go on.
- **A resumed run is never held back.** A paused root that is answered continues at once, whatever the cap. It counts as at work, so the
  tenant's queued roots and children wait until it is under its cap again. Many pauses answered together take a tenant over its cap.
- **An `IsolatedWorker` child** is held by `maxConcurrentPerTenant` and charged for as any other. An instance starts processes only for
  children that may run now, in their tenants' turns; the process claims its child within the cap, and one that finds the place taken
  exits, its child still queued. `maxConcurrentPerTenantOnInstance` starts no process for a tenant at that cap, and does not count the
  processes that run: a process is an instance of its own, and the one that started it cannot see that it only waits for its children.
- **The cap of one instance.** `maxConcurrentPerTenantOnInstance` counts the same way what this instance claimed from the queues, and
  leaves the tenants at the cap out of its claims. A tree the instance continues after a pause or a crash is not in it.
- **When a worker looks again.** A look that finds rows held by a cap claims none. The next one comes at once when a claim of this process
  ends, its run begins to wait for children, or a row is queued. The end of a run in *another* process
  wakes it only on SQLite, whose watch sees every write to the file. So while rows wait and `maxConcurrentPerTenant` is set the instance
  also looks again after `lookAgainAfter`, 5 seconds by default. A shorter time
  starts the row sooner and costs each instance a few more reads; above 30 seconds the sweep is first.
  `agboss.instance.queue.quota_skips` counts the looks at which a cap held every waiting row, these included.
- **What a claim costs.** With 10 000 waiting tenants a claim of the SQLite queues takes 0.2 to 1.5 ms, but about 13 ms under
  `TenantLeastInFlight`: its order begins with how many runs each waiting tenant has at work, so it reads all of them at every claim. Take
  another balancing when that many tenants wait at once.
- **Stores.** The in-memory and SQLite queues claim fairly. On a queue that does not say so (`static readonly claimsFairly = true`) the
  application is refused at its start, `[application.fair-queue-required]`, when a cap is set or the balancing is not `Fifo` — with a
  `tenantContext` too, whose default is `TenantRoundRobin`: set `balancing: QueueBalancingStrategy.Fifo` there. Whether the queues of a store
  package do is on its own page. The tenants' virtual times are one table (`tenant_queue_state`, deleted by the tenant's
  erasure). With both queues and the leases in one database `maxConcurrentPerTenant` is exact with no extra queries. When the root and child
  queues may be on different backends (`static store = { backend }`, fail-closed when either omits it — such as PostgreSQL roots + Redis children), each claim reads the other
  backend's `activeCountsByTenant(options?)` (passing `areLeasesElsewhere: true` when that queue cannot see the lease rows) and passes it as `externalActiveByTenant` (startup fails closed with `StoreError.DeploymentUnsupported` if
  either queue lacks it when `maxConcurrentPerTenant` or `TenantLeastInFlight` is active). `maxConcurrentPerTenant` is a **throttle**, not a hard
  cost ceiling: under split queues, claims under way at once on the two backends may pass the cap for a moment by the number of racing claimers
  and self-correct on the next claim. Hard limits of cost belong to `@Budget`. `maxConcurrentPerTenantOnInstance` still adds both queues on the
  instance. What a store must do, `static store = { backend }` on its queues included: [Your own store](Your-own-store#a-queue-that-claims-fairly-1616).
- **Roots of another build.** The warning `root-queue.build-blocked` tells of queued roots that this build may not start. While a tenant with
  waiting roots is at its cap it may count those roots too, or be silent until a place is free (#1901); the claims are right all the same.
- **Metrics.** `agboss.cluster.queue.tenants_active` and `agboss.instance.queue.quota_skips` ([Metrics](Metrics)); neither carries a tenant.

## Limits

- With the in-memory defaults nothing is shared between instances and nothing survives a restart:
  run one instance, or list shared stores.
- **SQLite on one file serves one machine**: its locks are local, so instances on several machines
  need a networked store (your own implementation over Postgres, Redis, …). A file on a network
  share is not supported.
- **SQLite in memory is not SQLite on disk**: a `:memory:` path gives each connection its
  own database — instances do not share it, a restart (`recoverApp()`) starts empty, and there are
  no locks between writers. A test of several instances or of a restart on SQLite uses a
  temporary file.
- With the in-memory defaults nothing survives a restart, so there is nothing to recover:
  recovery works with persistent stores (records, checkpoints, paused executions, leases).
- A stop releases its leases at once, but the other instances notice at their next sweep (within
  30 s); a crashed instance's trees wait for their lease to expire first (up to 30 s more).
- A cancel from another instance reaches a running execution within one lease renewal (7.5 s, or
  its next checkpoint write), not at once; one made before the execution's `running` record exists
  is not seen ([Cancelling from any instance](#cancelling-from-any-instance)).
- Fairness between tenants waiting for a model provider's slots is per instance (#266): the
  tenant-fair queue is in-process, and between instances a slot goes to whoever takes its lease
  first. So is the AIMD slowdown after a 429 — the pause itself, the hard caps (`maxConcurrentCalls`,
  `perMinute`) and an open circuit breaker are shared through `RateLimitRepository`.

## A model provider's rate limit across instances (#266)

`RateLimitRepository` holds three kinds of state, each atomic across instances:

- **slots** — `acquire(key, maxSlots, lease)` / `renew` / `release`: a provider's
  `maxConcurrentCalls` (`<provider>:slots`), a lease of a minute renewed while a call runs;
- **windows** — `addToWindow(key, amount, window, limit?)` (the new total, `undefined` when it would
  pass `limit`; `amount` 0 reads it) and `clearWindow(key)`: the per-minute calls and tokens, and a
  circuit breaker's failures;
- **pauses** — `pauseUntil(key, until)` (a later pause is kept) and `pausedUntil(key)`: the pause
  after a 429 (`<provider>:cooldown`) and an open breaker (`<provider>:circuit-open`).

`SqliteRateLimitRepository` keeps them in `rate_limit_slots`, `rate_limit_window_entries` and
`rate_limit_pauses`; a file an older version wrote gets the two new tables when it is opened. Your
own implementation (Redis, …) `extends RateLimitRepository` and implements all eight methods (`ping()` included, #300); the
published `rateLimitContract` (`@agboss/core/testing/contracts`, [above](#writing-your-own-store-the-published-contract-suites-481))
is the behaviour to match.

**Standalone executable proof:** [`05-cluster-work-stealing`](https://github.com/agbossjs/agboss-examples/tree/main/05-cluster-work-stealing) in [`agbossjs/agboss-examples`](https://github.com/agbossjs/agboss-examples) — see [Example](Example#standalone-verified-applications-agbossjsagboss-examples).
