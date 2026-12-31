# Running on PostgreSQL

Several instances of one application — pods on different machines, no shared disk — share their
execution trees, budgets, rate limits, history, mesh requests and the calls that leave the system
on one PostgreSQL database through [`@agboss/postgres`](https://github.com/agbossjs/postgres)
(#482, #483). This page is the core's view of it: how to install and wire it, what it assumes of the
database, its limits, and how it is proved. The mechanisms it rests on — the lease, fencing,
recovery — are on [Several-instances](Several-instances); every guarantee with its assumptions on
[Guarantees](Guarantees). The package's own README has each store's tables and SQL.

## Install

```sh
npm install @agboss/core @agboss/postgres
```

`@agboss/postgres` is released with the core as one train and has the core's version:
`@agboss/postgres` `X.Y.Z` declares the peer dependency `@agboss/core` `^X.Y.Z` and is built and tested
against that core (`RELEASE_CHECKLIST.md` in agbossjs/agboss). Its own
dependencies are `pg` and `zod`; the core gets no driver.
PostgreSQL 16 is what its CI runs on. The package's second entry, `@agboss/postgres/rag`, is an opt-in
hybrid knowledge base on pgvector; the stores never need it ([Knowledge bases](Knowledge-bases)).

## Wire the stores

Each store extends one core contract. The driver of the application's `@DatabaseStorage` creates
them all in place of the in-memory defaults or the SQLite stores — nothing else of the application
changes:

```ts no-check: @agboss/postgres is a package of agbossjs/postgres, not installed in this repository
import { Application, DatabaseStorage, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { PostgresDriver } from "@agboss/postgres";

// storages/desk.database-storage.ts — one storage component; the driver creates every store below
@DatabaseStorage({
  name: "desk-database-storage",
  driver: PostgresDriver({ url: secret("POSTGRES_URL") }),
  auditLogTtl: hours(24 * 30),
  ledgerEntriesTtl: hours(24 * 30),
  piiSecret: secret("PII_PSEUDONYM_KEY"),
})
export class DeskDatabaseStorage {}

@Application({
  name: "desk-application",
  version: "1.0.0",
  workflows: [DeskWorkflow],
  storage: DeskDatabaseStorage, // none of the stores below is listed in `providers`
  budgets: [ApplicationDailyBudget, TenantDailyBudget, ExecutionBudget],
  retention: { executionRecords: hours(24 * 30) }, // 30 days
})
export class DeskApplication {}
```

The driver creates, over one `pg` pool per instance, a store for every contract — twenty of them:
`PostgresCheckpointSaver` (the checkpoints, in the package's own tables and SQL),
`PostgresChildExecutionQueueRepository` (`ChildPlacement.AnyWorker` children),
`PostgresCostLedgerRepository` (budgets count every pod's spend), `PostgresExecutionHistoryRepository`
(`agboss executions export` on any pod), `PostgresExecutionAuditLogRepository` (the audit log),
`PostgresExecutionLeaseRepository` (one holder per tree, fenced by epoch),
`PostgresExecutionRecordRepository` (threads, records, scores, summaries),
`PostgresExecutionTreeRepository` (the shared state of one request), `PostgresFencedEffectRepository`
(a protected write once per step or business key), `PostgresRootExecutionQueueRepository` (the
durable root queue of `app.enqueue`, claimed fairly between tenants,
[Autoscaling](Autoscaling)), `PostgresExecutionStreamRepository` (execution streams),
`PostgresScheduleRepository` (`@Schedule` slots, each fired once across the pods,
[Schedules](Schedules)), `PostgresReflectionRollupRepository` (the hourly reflection rollups),
`PostgresExperimentRepository` (online experiments and their sticky pins),
`PostgresA2ATaskRepository` and `PostgresA2ADirectMessageRepository` (A2A), `PostgresMeshRequestRepository` (a mesh request
retried on another pod runs once), `PostgresOutboundCallRepository` (`Idempotency.sendOnce`: intents,
recovered on any pod), `PostgresPausedExecutionRepository` (a pause answered on any pod) and
`PostgresRateLimitRepository` (a provider's limits, 429 pauses and breakers across pods). Listing one
of them in `providers` beside `storage` is `[storage.providers-conflict]`.

The files of the executions are not among them: name `PostgresObjectDriver()` in
`@ObjectStorage({ driver })` to keep them in PostgreSQL ([Files for models](Files-for-models)). With a
`url` of its own that database is migrated by `agboss-postgres migrate`, not by `agboss db migrate`.

- **The settings.** The connection's settings — the URL, the pool size, the schema setup — are the
  options of the driver (`PostgresDriver({ url: secret("POSTGRES_URL"), … })`; `auth: RdsIamAuth(…)` or
  `CloudSqlIamAuth()` logs in with a cloud identity instead of a password), references read from the
  process when the application starts, so a missing variable fails the start naming it
  (`[environment.missing-variable]`, `config.environment`); a value of the wrong kind (a plain string
  for the URL, a pool size of 0) fails the start with `PostgresSettingsError`, naming the option,
  never the URL. With no storage the PostgreSQL stores fail the start naming the missing
  `@DatabaseStorage`. `PostgresConnection` itself need not be listed — the container creates it for the
  stores that inject it (#526 AC8); list it only when a component of yours injects it.
- **One pool per instance** (plus the `LISTEN` connections, [below](#connections-and-their-limits)). Every store injects `PostgresConnection`: one `pg.Pool` per application
  instance, opened at `onInit`, ended at `onDestroy` after its stores; every store's `ping()` is one
  `SELECT 1` (`app.checkReadiness()`).
- **The schema.** The tables go to the driver's `schema`, else the first existing schema of the
  connection's `search_path` (`public` by default) — two applications on one database each take their
  own, and the migration is given it as `--schema <name>`.
- **A2A tasks** (#824): the driver's `PostgresA2ATaskRepository` makes the same `messageId` sent to
  two pods at once start one execution, and `GetTask` / `ListTasks` read any pod's tasks. An
  application that serves A2A (`@A2AEndpoint`) on several instances without a shared task store does
  not assemble (`[a2a.task-store-not-shared]`, [A2A](A2A)).
- **A subclass** goes through public tokens only, with the store's own `deps`
  (`[PostgresConnection, StoreClock, ApplicationContext]`), as with the SQLite stores
  ([Several-instances](Several-instances#extending-a-sqlite-implementation)).

## One backend for the fencing stores

A fenced effect and an outbound call check the tree's lease **in their own transaction** (Wiki →
ADR-0026-Fenced-effects-check-the-lease-in-the-same-transaction), so the lease row and the effect's
rows must be in one database. `PostgresExecutionLeaseRepository`, `PostgresFencedEffectRepository`
and `PostgresOutboundCallRepository` declare `static store = { backend: "postgres" }` (#526, #825), and assembly
compares each listed fencing store's backend with the lease store's:

| Listed                                                              | At assembly                                                     |
| ------------------------------------------------------------------- | --------------------------------------------------------------- |
| the three PostgreSQL stores                                         | assembles                                                       |
| PostgreSQL leases with the in-memory or SQLite fenced effects/calls | `[application.store-backend-mismatch]`, both stores named       |
| PostgreSQL fenced effects/calls with any other lease store          | `[application.store-backend-mismatch]`, the hint names the lease store of `"postgres"` |
| two lease stores, or two stores of one fencing contract             | `[di.ambiguous-implementation]` (#539)                          |

A subclass inherits `"postgres"`. Fencing stores on a second database declare `"postgres:<database>"`
— all three, the same text. The child queue, the audit log, rate limits and the other stores are not
constrained, though nothing is gained by splitting them.

## Migrations

The schema is versioned SQL files shipped in the package (`migrations/NNNN_<name>.sql`), the checkpoint
tables and their indexes included, never created implicitly:

- **A command**, after the old version is stopped and before the new one starts — a Kubernetes Job
  or a pipeline step. **An upgrade with a `stop-required` step is stop → migrate → deploy**, never a
  rolling one ([ADR-0044](ADR-0044-Expand-contract-online-store-migrations)): scale the old
  Deployment to zero, run the Job, deploy the new version. A Helm `pre-upgrade` hook or an Argo CD
  `PreSync` Job runs while the old pods still serve, so it fits only an upgrade whose steps are all
  `online-safe` (`agboss db check --online-only` exits 0); see [Deploying on Kubernetes](Deploying-on-Kubernetes#upgrading-across-a-schema-change).
  An old pod that is still running after the migration writes in the old shape (a pause without its
  channel, no notice, a lease under a renamed column), and an idle one holds no lease, so no check can
  see it: stopping it is yours. When migrations are pending and an execution lease is live, `migrate`
  applies nothing and fails with `PostgresLiveLeasesError` (`postgres.live-leases`: the count and up to
  five holder ids); `--allow-live-leases` (in code `allowLiveLeases: true`) migrates anyway.

  ```sh
  npx agboss-postgres migrate   # the database: POSTGRES_URL; --url overrides it, but shows the password in the process list
  ```

  **From the application** (#1624): `agboss db status` reads the schema without changing it (the version applied and
  expected, the steps pending with their `safety` — `online-safe` or `stop-required` —, the live leases and instances, the
  rollout state); `agboss db check [--online-only]` gates a CI or Helm pre-upgrade hook (exit 0 when ready, 6 for
  `db.migration-pending`, `db.stop-required`, `db.schema-too-new`, `db.schema-incompatible` or `db.migration-incomplete`);
  `agboss db migrate [--online-only] [--allow-live-leases] [--dry-run]` applies the pending steps — an `online-safe` one
  beside the previous build, a `stop-required` one refused under `--online-only` (exit 6) and by live leases or instances
  (exit 4, `store.live-leases`, `store.live-instances`) unless `--allow-live-leases`. `agboss migrate db` is the old name of
  `db migrate` and says so in the envelope's warnings; `agboss migrate imports` is the source upgrade, no database.

  Exit codes of `agboss-postgres migrate`: `0` done (a second run prints `nothing to apply`), `1` the
  run failed (stderr: `agboss-postgres: the migration failed — <reason>`; the schema is not fully
  migrated: fix the reason and run it again), `2` a usage error.
- **Or in code**: `await migratePostgres({ url, signal })` → `{ schema, applied, version }`.
- **Or at start** with the driver's schema setup `SchemaSetup.MigrateOnStart` — for a single instance or a
  development database. With a `stop-required` migration pending on a migrated schema the start waits for live leases to
  lapse and fails with `PostgresLiveLeasesError` while one is live (a rolling restart over a running
  old pod is refused); `agboss-postgres migrate --allow-live-leases` overrides it. The wait is twice the longest lease the database shows
  (the lease of a running instance is renewed, so a custom lease duration is waited for too): at least a
  minute, at most ten, polled each second on the database's clock. A lease that outlasts ten minutes
  is refused: stop the old pods first.

Every run takes one advisory lock per schema (`pg_advisory_lock`, a session lock), so concurrent
runs serialize; each file runs in its own transaction; `agboss_schema_migrations` records each with
its checksum, and a file that changed after it ran fails the run (`PostgresMigrationChangedError`). A
schema change is always a new file. At start `PostgresConnection` compares the database with the
package: missing or older migrations are `PostgresSchemaMissingError` (naming the command and the
flag) unless the flag migrates them; a database **newer** than the package — a rolled-back
application — is `PostgresSchemaTooNewError` with or without the flag: migrations are never rolled
back, so roll the application forward, or run the newer image.

**Upgrading from 0.1.3** is a stop: 0.1.4 adds eighteen migrations, most of them `stop-required`. Stop
every instance, back up, migrate, then start 0.1.4 ([Upgrading to 0.1.4](Upgrading-to-0.1.4)); the
package's README lists each file.

## The checkpoint index (#962)

`PostgresCheckpointSaver.latestByStep` reads a marked thread's newest checkpoint by LangGraph's step
in one index walk ([Your own store](Your-own-store#the-checkpoint-savers-optional-latestbystep-962)).
The index, `agboss_checkpoints_latest_by_step`, is made with the table by the first numbered
migration: there is no separate index step.

## Connections and their limits

(The platform's side — pods, grace, probes, the autoscaler's maximum: [Deploying on Kubernetes](Deploying-on-Kubernetes).)

- **Count them.** Each instance opens at most the driver's pool size (default 10) connections, and an
  instance that executes holds up to three more, each a `LISTEN` of its own (queued children, queued
  roots, answered pauses); the migration command opens one. Pods × (pool size + 3), plus a
  migration Job during a rollout, plus everything else on the server, must stay under its
  `max_connections` (100 by default) — a pod that cannot connect fails its operations, and the
  framework's hand-over rules apply.
- **A pool of one never deadlocks** — every transaction runs on the one connection it took — but a
  small pool queues: a statement waits for a connection at most the URL's `connect_timeout` (10 s by
  default), and a lease renewal waits
  behind the work in flight. A holder whose renewal is late is safe — it trusts its lease only until
  `trustedUntil` and then hands the tree over ([Several-instances](Several-instances#the-execution-lease))
  — but a pool too small for `maxConcurrentSteps` makes hand-overs out of healthy pods. Size it to
  the steps an instance runs at once, plus a few.
- **`runOnce`'s `execute` holds a connection and the tree's lease row.** It runs inside the
  store's transaction, after `SELECT … FOR UPDATE` of the lease row, and a repository writes through
  the transaction's `PoolClient` (`PostgresConnection`'s `requireTransaction()`): everything it awaits holds that connection and that row lock, and the tree's own
  renewal waits for it. Keep `execute` to the business rows of that transaction; a call to another
  system belongs in `Idempotency.sendOnce`, which holds no transaction while it sends.
- **Poolers.** The migration command needs a session of its own (a session advisory lock): run it
  against the server, not through a transaction-mode pooler (PgBouncer `pool_mode = transaction`).
  The stores themselves run every atomic operation as one statement or one transaction and lock only
  with row locks and `pg_advisory_xact_lock`, which end with the transaction; they are tested against
  PostgreSQL directly, never behind a pooler. Behind a transaction-mode pooler a `LISTEN` hears
  nothing: queued work is still claimed, at the next sweep (every 30 s).
- **A lost connection** rejects the operation in flight; the pool drops the connection and opens a
  new one for the next. Nothing retries a write silently: the core's rules decide — a failed renewal
  past `trustedUntil` aborts the execution's signal and hands the tree over, so a pod never moves a
  tree whose lease it could not renew.

Two more things to size:

- **Scale to zero.** `kedaWakeQueryOf(driver, options)` gives a KEDA `postgresql` scaler its query
  ([Deploying on Kubernetes](Deploying-on-Kubernetes#scaling-a-worker-pool-to-zero)).
- **Very many waiting tenants.** With fair claiming the claims of the cluster run one after another;
  with about 50,000 waiting tenants one `tenant-least-in-flight` claim takes 150 to 390 ms (#2007).

## The cancel's fence (#909, #1117)

A tree's cancel mark is the column `cancel_requested_at` of the tree's **fence row**, in
`agboss_tree_fences` (one row per tree, keyed by `(tenant_id, root_execution_id)`, never a child's;
it also holds the stop, the external pause, the hold and the erasure marks). It is a row of its own,
not the root's lease row, so the root's renewals do not meet its children's fenced writes on it. The
fence of [ADR-0030](ADR-0030-A-cancel-is-a-fence) holds only when no instance of an earlier version
runs beside the newer ones.

The mark is written by `PostgresExecutionLeaseRepository.requestCancel`, which seeds the row when
there is none, locks it `FOR UPDATE`, sets the mark once (a repeat keeps the first time) and changes no
lease. It is read by `isCancelRequested` and by the fenced-effect and outbound-call stores in their own
transactions: after its lease and key checks a fencing transaction reads the row `FOR SHARE`, and the
cancel waits for every such share lock. So a write either holds the lock before the cancel (the cancel
answers after that transaction ends) or reads the committed mark. A long fenced `work` therefore delays
a cancel of its tree, never the other way round.

A mark is **never lifted** (#1117, [Guarantees](Guarantees) A18): no release, retire, take or takeover
removes it, because a still-live lease of a child of the cancelled tree would then write after the
cancel. Once a tree has ended, a sweep collects its rows (#1689), and a tree already collected takes no
new writes.

## What the guarantees assume of PostgreSQL

[Guarantees](Guarantees) lists every assumption; on PostgreSQL they read:

- **The database's clock decides a lease (#533).** Every statement that takes, renews, yields,
  reclaims, fences a write under or closes a lease reads `clock_timestamp()` inside itself — the
  server's wall clock at that statement, not `now()` (the transaction's start, which a statement
  that waited on a row lock would see in the past); a statement that decides on a row another
  transaction may hold reads it after its own `SELECT … FOR UPDATE` of that row. So the pods' wall
  clocks may disagree by any amount (tested at ± lease/2, ± lease, ± 10 × lease: agbossjs/postgres
  `tests/processes/clock-skew.test.ts`, `tests/stores/clock-authority.test.ts`): the store answers
  how long a lease has left, and each holder counts that down on its own monotonic clock, minus a
  1 s margin.
- **One clock, slewed** (A3). The database's clock is the primary server's. It must be slewed by
  NTP, never stepped: a forward step ends every live lease early by its size. A failover to a
  replica or a new primary whose clock differs is such a step — keep the servers on one NTP source.
- **Drift** (A4). The holder's clock and the server's together drift less than 1 s per 30 s lease
  (3.3 %; a healthy quartz clock drifts 0.005 %).
- **`READ COMMITTED`.** Every operation runs at PostgreSQL's default isolation; each store states
  its locking in its doc comment. A server whose `default_transaction_isolation` is changed is not
  tested.
- **Business rows in the same database** (A11). A fenced effect's work writes its rows on the
  transaction's own connection; a row written to another database is outside it.
- **Tests move time without the database.** Under `testWith` and the contract suites the stores
  take the test's clock as a parameter (`COALESCE($n::timestamptz, clock_timestamp())`, the
  parameter `null` in production), so the interleaving explorer explores the SQL, not database time;
  database time is what the process tests and the fault suite run on.

## When a COMMIT's outcome is unknown (#1017)

A COMMIT, or a single write outside a transaction, is classified by whitelist. It is a definite failure (the error as it is; the step fails, its undo may run) only when the error proves nothing was applied. Two kinds of error do:

- **pg never sent it**: "Client has encountered a connection error and is not queryable", "Client was closed and is not queryable" (these two messages, compared whole; pg-pool's "Connection terminated due to connection timeout" is not one of them). This holds for any statement.
- **The server answered that it aborted it**: an ErrorResponse of **severity `ERROR`**, of one statement, whose SQLSTATE class is one of the known ones:

  | class | name | example |
  | --- | --- | --- |
  | 09 | triggered_action_exception | a trigger raised |
  | 21 | cardinality_violation | an `ON CONFLICT DO UPDATE` that touches a row twice |
  | 22 | data_exception | a value out of range |
  | 23 | integrity_constraint_violation | 23505, also a deferred constraint at COMMIT |
  | 25, **except 25P03 and 25P04** | invalid_transaction_state | 25P02, 25006 |
  | 2F | sql_routine_exception | |
  | 38 | external_routine_exception | |
  | 40, **except 40003** | transaction_rollback | 40001, 40P01 |
  | 42 | syntax_error_or_access_rule_violation | a missing table or privilege |
  | 44 | with_check_option_violation | |
  | P0 | plpgsql_error | `RAISE`, `ASSERT` |

  25P03 (idle_in_transaction_session_timeout) and 25P04 (transaction_timeout) end the session from a timer, possibly after the commit record is durable; 40003 (statement_completion_unknown) says so by its name. They are unknown, although their class is listed.

Everything else is `StoreError.OutcomeUnknown` (source `transport`): every other SQLSTATE (08007, 08P01, XX000, 53100, 53200, 57P01, 58030, …), a socket, TLS or stream error, pg's framing errors, an error without a code, and anything that is not a `pg.DatabaseError`. Under a lease the holder then hands the tree over and the next holder reconciles.

- **Only `ERROR` severity is known.** A `FATAL` or `PANIC` of a listed class (for example 23505 with severity `FATAL`, which is what a pooler's synthetic error looks like) ends the session and is not the server's word that the transaction rolled back: it is unknown, and the connection is ended and never handed out again. Every later statement on it, a `ROLLBACK` included, rejects with the same unknown outcome.
- **The one-statement rule.** A server error is known only when the statement is one statement that cannot commit inside itself. A `CALL` or a `DO` may `COMMIT` inside itself before it raises, and so may a string of several statements (`;` with more after it): their server error, whatever its class, is unknown. The two "not queryable" errors stay known, because nothing was written to the socket.
- A command timeout (57014, "Query read timeout") is `StoreError.CallTimeout`, whatever the statement. A statement inside a transaction before its COMMIT, and a read, are never unknown: the transaction rolls back.

## A long fenced work can cost the tree its lease (#1334)

Every fenced write holds the row of the lease it runs under locked `FOR UPDATE` for its whole transaction: the tree's root lease, or an `AnyWorker` child's own. That lease's renewal takes the same row, so every renewal sent while such a fenced `work` is open waits for it.

- **A renewal that waits is not a hand-over.** The core bounds a background or checkpoint renewal at 5 s (`RENEW_BOUND`) and a timed-out one is an ordinary store error (`StoreError.CallTimeout`, "did not answer within 5000 ms (framework)"): the holder goes on. Renewals tick every quarter of the lease (7.5 s of 30 s) and the holder trusts the lease for 29 s after the last confirmed one, so two failed ticks in a row are survived and the next confirms ([Several-instances](Several-instances#a-store-call-that-never-answers-928), [Guarantees](Guarantees) P8).
- **A work that blocks every renewal for about three ticks costs the tree its lease.** That is roughly 20 s or more of a busy transaction (one that is not idle in the transaction). Three failed ticks in a row leave the holder with no trusted lease: it stops at its fence, and the tree is recovered by another instance once the lease lapses. Safety holds: every fence stands and nothing is charged twice; what is lost is liveness, up to one lease.
- A work busy for 3 s delays the renewal by 3 s; one busy longer than 5 s ends the renewal at 5 s with `StoreError.CallTimeout`, and the next tick confirms.
- **What does hand over** is a leased call that waits on the same row: `fence.renewNow()` before an outbound send, and another write under the same lease that locks the row. It ends at the driver's `timeouts.commandTimeout` (default 10 s) with an unknown outcome, and the holder hands the tree over. `commandTimeout` does not move the 5 s renewal bound (a command timeout above 5 s never fires first for `renew`).

Keep a fenced `work` to its database writes, short, and do the slow part (a call to another system) outside it. A work that idles inside the transaction is ended earlier, by `timeouts.idleInTransactionTimeout`.

## How the stores are proved

agbossjs/postgres's CI runs, on PostgreSQL 16, on every pull request, every push to `main` and nightly:

- **`storeConformance`** (#481, #526, `@agboss/core/testing/contracts`) in one call over every
  store — every published contract suite as `<contract> (PostgreSQL)`, two instances with two
  pools; `store set (PostgreSQL)` (the three fencing stores declare one backend, the leases their
  own contracts ran on); and `interleavings (PostgreSQL)`, the explorer of #533, every schedule of
  two instances four steps deep and 50 seeded walks of three. Nothing is left out (`without`); a
  broken lease store fails it (`tests/contracts/explorer-bites-*.test.ts`).
- **`faultSuite`** (#484, `@agboss/core/testing/faults`) on the full store set: the core's fixture
  application in real `node` pods on one database, each through a TCP proxy of its own, killed,
  stopped, frozen and cut off it in all of the core's scenarios, every invariant checked after each
  ([Guarantees-across-processes](Guarantees-across-processes)). It runs on the real clock — the
  database decides a lease's expiry at its own rate, so a faster pod clock would test another lease
  than the core's (#607) — split over three parallel jobs (`shard: "env"`, `AGBOSS_FAULT_SHARD`,
  #831), its sabotages included.
- **Two-process tests** of each acceptance criterion: a pod killed mid-step and its tree taken
  over, `AnyWorker` children claimed once, a pause answered on the other pod, a shared budget and
  rate limit, the history export, mesh deduplication, and a payment whose pod froze mid-charge
  recovered, never sent twice.
- **Migrations**: a second run changes nothing (a schema dump compared), concurrent runs serialize, a
  changed file fails, and a database too old or too new fails the start.

A store of your own on another database follows the same path: [Your-own-store](Your-own-store).

## Compressing what a checkpoint holds (#1661)

A workload that passes a megabyte of numbers through a graph of five steps writes five megabytes of checkpoint, and as much to the
write-ahead log. `@DatabaseStorage({ compression })` compresses the stored payloads, losslessly, before they are sealed with
`piiSecret` (`compress → encrypt`: ciphertext does not compress), and decompresses them after they are opened:

```ts no-check: @agboss/postgres is a package of agbossjs/postgres, not installed in this repository
import { Compression, DatabaseStorage, secret } from "@agboss/core";
import { days } from "@agboss/core/units";
import { PostgresDriver } from "@agboss/postgres";

@DatabaseStorage({
  driver: PostgresDriver({ url: secret("POSTGRES_URL") }),
  auditLogTtl: days(30),
  ledgerEntriesTtl: days(1),
  piiSecret: secret("PII_PSEUDONYM_KEY"),
  compression: Compression.zstd(), // gzip(), brotli(), deflate() or a PayloadCompressor of your own
  additionalDecoders: [], // a custom codec you stopped writing with, kept to read what it wrote
})
export class AppDatabaseStorage {}
```

Left out, nothing is compressed and a row stays plain JSON in a database client. A payload under `minBytes` (4 KB) or that does not
shrink is stored as it is. The compressed text is self-describing (`agboss:cmp:v1:<codec>:<size>:…`), so rows written without
compression, or with another built-in codec, still read — switching codecs strands nothing; a custom codec you rotate away from goes
in `additionalDecoders`, else the row is `StoreError.UnknownCompressionCodec`. A payload that would expand past
`maxDecompressedBytes` (32 MB) is refused (`StoreError.PayloadTooLarge`) without being held whole. The scope a node reads is never
compressed or summarised: only what the store keeps is smaller.

The same codec compresses the payload of a root queued with `app.enqueue` (`root_execution_queue.payload`: the input and the
contexts), before it is sealed and expanded after it is opened, so a worker runs exactly the input that was queued. A payload under
`minBytes` is stored as it was before. An enqueue whose payload is past the compressor's `maxDecompressedBytes` is refused up front (`StoreError.PayloadTooLarge`, nothing
queued); a row past it that an older build wrote ends its root `failed`, recorded, and is not claimed again.

A row whose codec no worker has a decoder for does not spin a worker. The row keeps the codec id beside the payload, in the clear
(`root_execution_queue.payload_codec`), and the claim skips a row whose codec the claiming worker does not read — and the later rows of
its thread, which wait behind it: a thread never runs out of order past an unread row. Every look that passes over such a row logs
`root-queue.codec-skipped` (its codec, how long it has waited) and the gauge `agboss.instance.roots.codec_skipped` counts them; a worker
that knows the codec (a newer build in a rolling deployment, or one that lists it in `additionalDecoders`) claims the row. After
`@DatabaseStorage({ unknownCodecWait })` (default ten minutes: twenty claim timeouts) the row is claimed by any worker and its root
ends `failed` with `queue.codec-unknown` (`StoreError.QueueCodecUnknown`). A store of your own that keeps no `payloadCodec` is met at
the claim instead: the worker puts the row back until the same instant, but cannot hold the thread behind it.

**Rolling out a codec or a limit.** A root fails for a payload it cannot open by the setting of the worker that claimed it: a payload past
that worker's `maxDecompressedBytes` ends its root `failed` at once, and a row of a codec no worker reads waits `unknownCodecWait` counted
from the enqueue — not from the last worker that skipped it — before any worker ends it. So in a rolling deployment roll the decoders (the
new codec in `additionalDecoders`) and any raised limit out to every worker **before** a build enqueues rows that need them, or keep
`unknownCodecWait` above the rollout time plus the time the queue takes to drain. A backlog older than `unknownCodecWait` is claimed by
the first worker that cannot read it.

A profile may set the codec per environment, in TypeScript (a codec is code; a `.config.yaml` refuses it): `dev` stays plain
readable JSON, `prod` compresses.

```ts no-check: @agboss/postgres is a package of agbossjs/postgres, not installed in this repository
import { Compression, defineConfig } from "@agboss/core";

// src/config/prod.config.ts
export default defineConfig({
  databaseStorages: {
    "app-database-storage": {
      compression: Compression.zstd(),
      additionalDecoders: [Compression.gzip()], // the codec the declaration used to name, so its rows still read
    },
  },
});
// src/config/dev.config.ts: `compression: Compression.none()` switches the declared compression off
```
