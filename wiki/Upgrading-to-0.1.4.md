# Upgrading to 0.1.4 — stop, migrate, start

This page is for you if you run 0.1.3 in production. It says what to do in which order, what to change in your code, and what
behaves differently.

**Status: 0.1.4 is not released yet.** Changes that are still being merged are added here until the release.

0.1.3 and 0.1.4 cannot work on one database at the same time. There is no rolling update for this step: stop every 0.1.3
instance, migrate the database, start 0.1.4. This holds for SQLite, PostgreSQL, MySQL and MongoDB
([ADR-0044](ADR-0044-Expand-contract-online-store-migrations)). There is no way back except a restored backup.

**Warning: the first start of 0.1.4 deletes data that 0.1.3 left: finished runs, turns of threads and kept execution history.** It cannot be
undone. Check these settings, and back up, before that start:

| What is deleted | When | What keeps it |
| --- | --- | --- |
| a finished run older than `runTtl`, of a workflow with no `@Memory` | the first retention sweeps | `retention: { runTtl: Ttl.Forever }` on `@Application`, or a duration that is long enough; a `@Workflow({ runTtl })` wins over it, so check those too |
| the older turns of a thread with a `@Memory`, past the `keptHistory` you set on it | the next run of that thread | `keptHistory: KeptHistory.Unlimited` on the `@Memory` |
| kept execution history of ended runs older than the workflow's `historyTtl` duration, where it is shorter than `retention.executionRecords`; 0.1.3 did not apply it | from the first retention sweep, which runs at the start | `historyTtl: Ttl.Forever` (the application's `executionRecords` still applies) or a long enough duration, also in the profiles that set it |
| every kept record of ended runs of a workflow with `historyTtl: Ttl.None`, those written before it was switched to `Ttl.None` too | from the first retention sweep | another `historyTtl` |
| runs held longer than the `ttl` of a hold policy: they are cancelled and undone, which 0.1.3 never did | soon after the start | look at `app.listHeld` before the upgrade |

The history rows apply when the application sets `retention.executionRecords`. A run that is paused or running keeps its record until it
ends. `runTtl` and `keptHistory` delete threads and runs, not the execution history, and `historyTtl` deletes only the history.
Details: [`runTtl`](#every-workflow-without-a-memory-needs-runttl), [`keptHistory`](#every-memory-needs-kepthistory),
[history](#what-behaves-differently) (#1318).

What was removed or renamed has no alias unless this page names one.

| Your application | Read |
| --- | --- |
| every application | [The order](#the-order), [Workflows and the application](#workflows-and-the-application), [What behaves differently](#what-behaves-differently) |
| calls models, uses decision models or embeddings | [Agents and models](#agents-and-models) |
| waits for people's answers | [Channels and pauses](#channels-and-pauses) |
| calls other systems with `Idempotency.sendOnce` or an `@A2AAgent`, and has a `piiSecret` | [Finish the calls that left the system](#finish-the-calls-that-left-the-system) |
| runs `agboss` in CI or in scripts | [CLI, gates and evals](#cli-gates-and-evals) |
| has a store of its own | [A store of your own](#a-store-of-your-own) |

The defects of 0.1.3, each with what to do after the upgrade, are on [Known issues of 0.1.3](Known-issues-0.1.3).

## The order

1. [Prepare the new version](#1-prepare-the-new-version) while 0.1.3 still runs.
2. [Drain](#2-drain): let the open work end, above all the calls that left the system.
3. [Stop every 0.1.3 instance](#3-stop-every-instance), idle ones too.
4. [Back up and migrate](#4-back-up-and-migrate) each database.
5. [Start 0.1.4](#5-start-014) and check.

### 1. Prepare the new version

- Upgrade `@agboss/core`, `@agboss/cli` and every store and channel package you use to 0.1.4 together.
- Make the changes of [What you change in your code](#what-you-change-in-your-code) that apply to you. Do it before the
  migration: `agboss db migrate` builds your application, so an application that does not assemble cannot migrate.
- Set `runTtl`, `keptHistory` and `historyTtl` as you want them (the warning at the top).
- Run `agboss check` until it passes.
- If you attest your builds, build and attest again ([CLI, gates and evals](#cli-gates-and-evals)). A manifest of 0.1.3 stops the start.
- Leave `idempotencySecret` and `piiSecret` as they are. A new `idempotencySecret` goes out later, in two rollouts, once every
  instance runs 0.1.4 ([Several instances](Several-instances)).

### 2. Drain

Take the traffic away and let the running executions end. A running or a paused execution survives the upgrade: a stopped
instance hands it over, and 0.1.4 goes on from its last checkpoint, if the new build may continue it
(`agboss check --against <snapshot>` tells you, see [CLI](CLI)). Two kinds of work are better ended on 0.1.3.

#### Finish the calls that left the system

**Who is affected.** An application with `@DatabaseStorage({ piiSecret })` that uses `Idempotency.sendOnce` or calls an `@A2AAgent`. Without a
`piiSecret` 0.1.4 reads the calls of 0.1.3 and replays them; only a call whose outcome stays unknown holds the execution
(`effect-outcome-unknown`, [below](#what-behaves-differently)).

0.1.4 seals the stored request, result and error text of such a call. 0.1.3 stored them in clear. The migration does not seal them, and 0.1.4
does not read a call in clear when there is a `piiSecret`. Two kinds of execution meet such a call:

- **Carried over:** it began on 0.1.3, and its step looks at its call again. The process died during the step, for example, or an undo needs the call.
- **Same business key:** it begins on 0.1.4 and uses a business key (`key: "order:17"`) that 0.1.3 used, while the old call is kept: until its
  `ttl` after it ended, and without a limit while it is pending.

**What to do before the stop.**

1. Take the traffic away and leave 0.1.3 running. It finishes the open work by itself, also what a dead process left.
2. Look for open executions that made a call. This runs on 0.1.3. It needs `retention.executionRecords`:

<!-- snippet-context
import { ExecutionHistoryStatus, type App } from "@agboss/core";
declare const app: App;
-->

```ts
const tenantId = "default"; // with a tenantContext: each of your tenants in turn
const affected: string[] = [];
let cursor: string | undefined;
do {
  const page = await app.listExecutions({
    tenantId,
    status: [ExecutionHistoryStatus.Running, ExecutionHistoryStatus.Paused],
    ...(cursor === undefined ? {} : { cursor }),
  });
  for (const { rootExecutionId, threadId } of page.items) {
    const calls = await app.outboundCallsOf({ tenantId, rootExecutionId });
    if (calls.length > 0) affected.push(threadId);
  }
  cursor = page.nextCursor;
} while (cursor !== undefined);
```

   Without `retention.executionRecords` there is no list
   of open executions; `app.pendingOutboundCallsOf({ tenantId })` still lists the calls without an outcome.
3. Let these executions end: answer their pauses, or end them with `app.cancel` or `app.stop`. Repeat step 2 until the list is empty. A paused execution on
   the list is a risk only when its step or an undo needs the call again; you may decide to take it over.
4. If your business keys repeat, find out how long the old calls are kept. 0.1.3 has no command for it, so ask the database (on SQLite the table is
   `outbound_calls`, on MongoDB the collection `agboss_outbound_calls`):

```sql
SELECT status, COUNT(*), MAX(expires_at) FROM agboss_outbound_calls WHERE business_key IS NOT NULL GROUP BY status;
```

   (`expires_at` is in milliseconds since 1970 on SQLite and MySQL.) Wait until that time, or accept that executions with those keys are held. You can also delete rows with the status `completed`. Then the next
   call with that key **is sent again**: do it only for keys that never come again, or where a repeat does no harm.

**What you see if you did not.** The execution is held: `status: "paused"`, `isHeld: true`, `holdReason: "checkpoint-unreadable"`. The log has `execution.held`,
`app.listHeld` and `agboss holds list` show it, and `app.outboundCallsOf` shows the call with `unreadable: true`. **Nothing is sent twice**, nothing is undone,
and no `.onError` runs.

**How it ends.** Not by a lift: there is no key that opens the call, so the execution is held again at the next sweep. The log line `execution.held`
says so: `it needs an outbound call that was stored unsealed`. When it says `fix the cause, then lift the hold`, the call or the checkpoint is
sealed under another secret, or damaged: restore it ([Held executions](Held-executions)). A checkpoint that was itself stored unsealed, before the
application had a `piiSecret`, gets that same line, but no secret opens it: end the execution with `app.stop`.

1. Look in the other system whether the call took effect. Its `idempotencyKey` is in the listed call.
2. End the execution with `app.stop(threadId)`. Its steps are not undone, so undo by hand what must be undone.
   `app.settleOutboundCall` writes down the outcome of a pending call, but does not free the execution: the stored request stays in clear, so the call stays unreadable.
3. A new execution with the same business key is held too, as long as the old row is there. Delete that row when you know that the call may be sent again,
   or start the new execution with another key.

#### Answer the open pauses, where you can

A pause that 0.1.3 opened for a group (a Telegram chat, a Slack channel, a GitHub team) cannot be answered by the group on 0.1.4 until you
[reassign it](#only-an-assignee-answers); the thread's owner can still answer a pause that was theirs to answer. The fewer are open, the less there is to do.

### 3. Stop every instance

Stop workers, web instances, cron jobs and developer machines that open the same database. Stop every application that shares the
database, not only the one you upgrade.

```sh
kubectl scale deployment/agboss --replicas=0 && kubectl wait --for=delete pod -l app=agboss --timeout=120s
```

- Pause an autoscaler first (a KEDA `ScaledObject`), or it starts the old version again.
- Do not run the migration from a Helm `pre-upgrade` hook or an Argo CD `PreSync` job here: the old pods still run then
  ([Deploying on Kubernetes](Deploying-on-Kubernetes#upgrading-across-a-schema-change)).
- An instance that gets `SIGTERM` and closes the app (`handleSignals: true`, `serveAppHttp` or your own handler) gives its running steps `shutdownTimeout` and hands the rest over. One that is killed leaves its
  leases behind: they run out after 30 seconds.

- With Redis leases or a Redis child queue: delete the old keys now, before 0.1.4 starts ([Running on Redis](Running-on-Redis) lists them).

**What may stay running:** the database server, a Redis server, and other applications that have a database of their own, those you call
over A2A or MCP too.

**What you lose if a 0.1.3 instance goes on** beside 0.1.4. The schema is checked when a store is opened, so an instance that is
already connected is not stopped by the migration:

- It checks no assignee: anybody can answer a pause that is meant for one person. What it writes back has lost the group and the
  organisation of the pause.
- Its `app.eraseData` does not know the root queue and the execution streams, and reports success although rows are left there.
- With a `piiSecret` it hands the sealed text of a call on as the call's result.
- Its cleanup may remove what a waiting root needs to start.
- It refuses to read a usage record with the new cost source `estimated`.

### 4. Back up and migrate

Make a backup first. A 0.1.3 build refuses a migrated database at its next start (`StoreError.SchemaTooNew`).

Run these with the 0.1.4 CLI and your changed application:

```sh
agboss db status             # what is applied, what is pending, who is still live
agboss db migrate --dry-run  # what would be applied
agboss db migrate
agboss db check              # exit 0: the schema is current
```

| Store | Command | At the start of the application instead |
| --- | --- | --- |
| PostgreSQL | `agboss db migrate`, or `npx agboss-postgres migrate` with `POSTGRES_URL` set | `SchemaSetup.MigrateOnStart`, for a single instance |
| MySQL | `agboss db migrate`, or `npx agboss-mysql migrate` with `MYSQL_URL` set | `SchemaSetup.MigrateOnStart`, for a single instance |
| MongoDB | `agboss db migrate`, or `npx agboss-mongodb migrate` with `MONGODB_URL` set | `SchemaSetup.MigrateOnStart`, for a single instance |
| SQLite | `agboss db migrate`, or nothing | always: the first start migrates the file |

Without a migration a start on PostgreSQL, MySQL or MongoDB is refused.

- `agboss db migrate` ends with exit 4 while something still runs: `store.live-leases` or `store.live-instances`. Stop it, wait about
  30 seconds, try again. Use `--allow-live-leases` only when you are certain that no old instance runs.
- `--online-only` is refused with exit 6 (`db.stop-required`). That is right for this step.
- `agboss migrate db` is the old name of `agboss db migrate`. It still works and warns.

**SQLite.** The first start of the application migrates the file.

- It waits for the leases of a killed process, a minute at most, and warns with `AGBOSS_SQLITE_LEASE_WAIT`. You need to do nothing.
- It refuses at once with `StoreError.LiveLeases` when another process takes or renews a lease meanwhile: stop that process.
- It also refuses at once when a lease does not run out: the clock of the host was set back, or you use `@ClusterStorage` beside
  SQLite. Make sure that no old process runs, then run `agboss db migrate --allow-live-leases` once.
- It does **not** see an old process that holds no lease at that moment. Stop every one yourself.
- `agboss db migrate`, `agboss executions watch` and `agboss executions export` do not wait. They refuse while a lease is live.
- A migration that was killed is shown by `agboss db status` as `finish-interrupted-migration`. The next start, or
  `agboss db migrate`, finishes it.

### 5. Start 0.1.4

Start your instances. The first start warns once for each workflow, `config "…" changed without a version bump`, also when you changed nothing: 0.1.4
computes that hash in another way. The executions of 0.1.3 go on all the same.

Then look at three things:

1. `agboss db check` lists the open pauses that name persons, 100 at most. Reassign each one that names a chat, a channel or a team
   ([how](#only-an-assignee-answers)).
2. `app.listHeld` lists the executions that wait for an operator ([Held executions](Held-executions)).
3. Go through the lines "After the upgrade" on [Known issues of 0.1.3](Known-issues-0.1.3).

Rolling updates are possible again from 0.1.4 on, whenever `agboss db check --online-only` ends with exit 0.

**If 0.1.3 and 0.1.4 did run side by side:**

- An erasure that 0.1.3 ran is finished by the next retention sweep of 0.1.4, which warns with `AGBOSS_ERASURE_FINISHED`.
- On SQLite the first retention sweep rewrites the file once, also when you never erased anything: about 0.6 s per 100 MB on a fast SSD, more on
  a slow disk, and nobody writes to the file meanwhile. It removes what earlier erasures left in unused space. A file above 256 MB is left as it
  is, and nothing says so: run `VACUUM` and then `PRAGMA wal_checkpoint(TRUNCATE)` on it before you start 0.1.4, or set
  `SqliteDriver({ maxErasureRewrite })`.
- When the log says `root-queue.build-blocked`, a queued root waits for a build that is gone. Start one instance of the build that
  queued it, in any role.

## What you change in your code

### Workflows and the application

#### Removed names and changed types

| 0.1.3 | 0.1.4 |
| --- | --- |
| `prompt: file("./agent.prompt.md")`, the type `PromptInput` | `prompt: "./agent.prompt.md"`, `string`; read any other text file with `readFileSync` (#1347) |
| `input.variant === OfferDto` in a judge | `input.output instanceof OfferDto`; `testUnit(Judge)` takes no `variant` (#1290) |
| `PiiRefusalShape` | removed; declare `@PiiPolicy` without it (#1301) |
| `interface X extends EndedChildRecord` or `ChildExecutionRecord` | both are unions on `status`: use an intersection (#1341) |
| `temperature` of `AgentsConfig` and `ResolvedModelSettings`, `probability` of a guardrail record | optional: handle `undefined` (#1703) |
| `holderInstanceId`, `scopeKey`, `token` on `ExecutionAuditEventBase` | they are on `LeaseAuditEventBase`; narrow by `kind` first |

#### `testWith` runs on stores in memory

`testWith(App)` no longer opens the database that `@Application` lists (#1625). Add `storage: "listed"` to the tests of the database itself, to
those whose application has a repository on the storage's connection, to those that spy on a store they list, and to those whose profile names a
test database. See [Testing](Testing).

#### Every workflow without a memory needs `runTtl`

A workflow with no `@Memory` must say how long its finished runs stay (#1661). Without it the application does not assemble:
`[limits.run-ttl-required]`.

```ts no-check: 0.1.3
@Application({ workflows: [RefundWorkflow] })
export class SupportApplication {}
```

```ts no-check: a fragment
@Application({ workflows: [RefundWorkflow], retention: { runTtl: days(30) } })
export class SupportApplication {}
```

- `@Workflow({ runTtl })` sets it for one workflow. A duration, `Ttl.Forever` or `Ttl.None`.
- `retention.idleThreadTtl` is the older name and still counts when `runTtl` is not set.
- **It counts for the runs 0.1.3 left.** What is older goes with the first sweeps. Choose `Ttl.Forever` if you are not sure; it warns with
  `[retention.unbounded-storage]`, which is an error under `language: { warnings: error }`.
- `Ttl.None` on a workflow with a memory is `[limits.run-ttl-conflicts-with-memory]`, also when it comes from the application.
- Such a workflow no longer stores its start input in `Turn.task`; the text there is `start <name> [stateless]`. Code that read the
  input from it takes it from the execution history.

#### Every memory needs `keptHistory`

A `@Memory` must say how much of a thread it keeps (#1661). Without it the application does not assemble:
`[memory.kept-history-required]`.

```ts no-check: a fragment
@Memory({ ttl: days(90), keptHistory: { maxSize: megabytes(8), maxTurns: 1000 } }) // under about 10 MB a thread
@Memory({ ttl: days(90), keptHistory: KeptHistory.Unlimited }) // every turn, as 0.1.3 did
```

Give a size, a number of turns or both; with both the limit reached first applies. The size counts what is stored after compaction. The
oldest turns past the limit are removed when the next run of the thread begins, **those of 0.1.3 too**; a memory that compacts summarises
them first. See [Memory Management](Memory-Management#how-much-of-a-thread-is-kept-kepthistory-1661).

#### `sensitive` fields of an A2A agent need a `piiSecret`

An application on a durable database that reaches an `@A2AAgent` whose `input` or `output` has a `sensitive` field needs
`@DatabaseStorage({ piiSecret })` (#1763). Without it: `[pii.secret-required]`.

If you add a `piiSecret` only now, the calls and checkpoints that were stored without one cannot be read any more. End the open
executions first.

#### Read sensitive values from the output, not from the record

`result.record`, spans and log entries hide every `sensitive` field now, as the history did (#1763).

| 0.1.3 | 0.1.4 |
| --- | --- |
| a tool's sensitive value read from `result.record` | `result.output` or `result.toolCalls` |

#### A failed undo of a child workflow is an error

`app.execute` and `app.cancel` reject with `ExecutionError.CompensationFailed` when a child workflow could not undo a step (#1860). Before, the
execution ended `cancelled` and said nothing. A parallel launch fails the same way, and no `.onError` takes that error.

<!-- snippet-context
import { ExecutionError, type App } from "@agboss/core";
declare const app: App;
declare function tellTheDesk(threadId: string, failures: readonly unknown[]): void;
-->

```ts
try {
  await app.cancel("thread-17", { tenantId: "acme" });
} catch (error) {
  if (!(error instanceof ExecutionError.CompensationFailed)) throw error;
  tellTheDesk("thread-17", error.failures); // these steps are not undone
}
```

#### Nothing leaves the process inside `runOnce`

Inside `Idempotency.runOnce` only the effect's own write and reads of the same database are allowed. These are now refused with
`IdempotencyError.ExternalCallInTransaction`, before anything is sent or changed: MCP and A2A calls, `Files.save` and `Files.read`, the `search` of a
`@Rag` and every model call (#1317; a local file store, a SQLite index and a cached answer count too). Make such a call before `runOnce` and use
its result inside, or use `sendOnce`.

A call that starts or moves an execution is refused the same way (#1894): the
transaction does not cover what another execution does. This holds for `app.execute`, `app.enqueue`, `app.resume`, `app.cancel` and the others that
change something. Calls that only read are allowed.

```ts no-check: 0.1.3
await this.idempotency.runOnce({
  name: "ship",
  ttl: hours(24),
  execute: async (transaction) => {
    await markShipped(transaction, orderId);
    await this.app.enqueue(NotifyStart, { orderId });
  },
});
```

```ts no-check: a fragment
await this.idempotency.runOnce({
  name: "ship",
  ttl: hours(24),
  execute: (transaction) => markShipped(transaction, orderId),
});
// after it, or in a step of its own; the key makes a repeat harmless
await this.app.enqueue(NotifyStart, { orderId }, { idempotencyKey: `notify:${orderId}` });
```

#### A test moves the clock for an erasure

`app.eraseData` takes a lease's length (30 s) more when it reaches at least one execution (#1689). In a test this is the test's clock, so a
test that only awaits the call waits for ever.

```ts no-check: 0.1.3
await app.eraseData({ ownerId });
```

```ts no-check: a fragment
const erasing = app.eraseData({ ownerId });
await clock.advance(seconds(31));
await erasing;
```

#### Add a `piiSecret` only when the root queue is empty

With a `piiSecret` a worker opens only sealed payloads: a root that `app.enqueue` queued before there was a secret is not run any more, and a worker
that has no secret yet, or another one, cannot open the roots queued under it (#1609). Such a root stays queued. The worker says so once
(`root-queue.refused`), leaves it to an instance that can open it, claims the other roots and tries it again now and then, at least every four
minutes. Later roots of its thread may run before it. It is not ended `failed`, however long it waits, for the worker with the wrong secret may be
the only one that cannot open it.

So, to add a first `piiSecret` to an application that queues roots:

1. Stop what calls `app.enqueue`, and let the workers empty the queue (`agboss.cluster.roots.queued` is 0).
2. Stop every instance, then start all of them with the secret.
3. Let the callers in again.

If plain roots were left in the queue, a `root-queue.refused` warning names each one a worker met: cancel it, and queue it again under a new
`idempotencyKey`. Or start an instance without the secret until it has run them; it cannot open the sealed ones and leaves them to the others.

To replace a secret, name the old one in `previousPiiSecret`: the queued roots still open. Give both to every worker before an instance queues
under the new one.

A queued root of a workflow that no worker has waits in the same way, until an instance that has the workflow starts or you cancel it.

#### Tenants take turns in the queues

With a `tenantContext` the workers now claim queued roots and children in turn between tenants, not in the order they came (#1616). To keep the
order of 0.1.3:

```ts no-check: a fragment
@Application({ queueFairness: { balancing: QueueBalancingStrategy.Fifo } })
```

You need this line when a queue store of yours, or of a package, does not claim fairly yet: the start is refused with
`[application.fair-queue-required]`. A tenant's `weight` is a whole number from 1 to 1000.

#### Say which A2A agents are AGBoss applications, and sign

After a timeout, a 5xx or a `401` a message is sent again only to an agent that you declare, and only when the mesh signs it (#1619). Without
both, the message goes out once and the call ends as `OutboundCallError.Unreconciled`.

```ts no-check: a fragment
@A2AAgent({ target: { application: "billing-application" } })
@Mesh({ signingKey })
```

The agent has to take part in the mesh. `mesh: A2AMesh.IfSupported` lifts that, but a call that is not signed is never sent again
([A2A](A2A#7-declared-contracts-398-pr-3)).

#### An S3 prefix or endpoint that a URL would change

`S3Driver` refuses at the start a `prefix` with `#`, `?`, `%`, `\` or a `.` segment, and an `endpoint` with a user, a password or a query (#1400). A
prefix with `%20` worked and kept its files under the decoded name: write `my app/` for `my%20app/`. Move a user and a password to
`accessKeyId` and `secretAccessKey`, or to `auth`.

#### `app.unpause` can answer `queued`

`app.pause` now holds a root that still waits in the durable queue; 0.1.3 answered `not-running` and the root ran (#1890). `app.unpause` puts it back in
its place and answers at once, without a result. So its type is `UnpauseOutput`, and code that reads the output looks at the status first:

```ts no-check: a fragment
const output = await app.unpause(threadId);
if (output.status === "queued") return; // it never began; a worker starts it
```

#### New cases in a `switch`

A `switch` that covers every value of one of these no longer compiles, or falls through:

| Enum | New value |
| --- | --- |
| `StoreErrorKind` | `Unavailable`, `PayloadTooLarge`, `UnknownCompressionCodec`, `CredentialsUnavailable`, `DatabaseAuthFailed` |
| `StoreOutcomeSource` | `Store` |
| `ExecutionErrorKind` | `UnknownExecution`, `RoleForbidden` |
| `StepErrorKind` | `TranscriptionIncomplete`, `RagIndexEmpty` |
| `ConfigErrorKind` | `CredentialsUnavailable` |
| `HoldReason` | `EffectOutcomeUnknown`, `VariantUnavailable`, `AnswerNotTaken`, `TakeoverLimit`, `TakeoverCeiling`, `Unrecognised` |
| `ExecutionAuditEventKind` | `Forked`, `OutboundCallLeft`, `OutboundCallSettled`, `ToolAnswerWithheld`, `Unrecognised` |
| `OutboundCallErrorKind` | `NotExecuted`, `NotFound`, `NotPending` |
| `OutboundCallEventOutcome` | `AnsweredAfterSettlement` |
| `IdempotencyErrorKind` | `EffectUndone` |
| `CompensationStatus` | `Skipped` |
| `EraseStatus` | `WaitingForForks` |
| `CostCategory` | `ShadowExperiment` |
| `InterruptReason` | `Dropped` |
| `PauseErrorKind` | `OwnExecution` |
| `CostSource` | `Estimated`: the provider billed a call and reported no usage |
| `ThreadStatus`, `StatusTrigger` | `Queued`, `Enqueue` |

#### Stricter arguments

- `app.eraseData` with an `actorId` beside an `ownerId` or a `threadId` is an error; before, one of them was passed over.
- `anonymiseOrgId` and `reassignOpenPausesTo` are refused without an `actorId`.

### Agents and models

#### A score is a fraction, `level` is the integer

The `score` of a `Decision.score` answer is now the number the provider gives, for example `1.73` (#1703). The integer is the new `level`.
**The compiler does not tell you**: both are numbers.

```ts no-check: 0.1.3
if (answers.urgency.score === 2) return "high";
```

```ts no-check: a fragment
if (answers.urgency.level === 2) return "high";
```

Look at judges, routers, guardrails and everything that reads the `legend` by the score.

#### Embeddings: set `maxBatchSize`

The framework no longer cuts a long list of texts into requests (#1732). It was 100 texts a request, and 1 or 250 on Vertex AI. Now all texts of one
`embed` call, or of one index build, go in one request, and a provider that takes fewer refuses it. To keep the old behaviour, set the limit of your model:

<!-- snippet-context
import { secret } from "@agboss/core";
import { OpenAiCompatibleEmbeddingsDriver } from "@agboss/core/models";
-->

```ts
export const driver = OpenAiCompatibleEmbeddingsDriver({
  baseUrl: "https://api.openai.com/v1",
  apiKey: secret("OPENAI_API_KEY"),
  maxBatchSize: 100, // 1 for gemini-embedding-001 on Vertex AI
});
```

#### An hour of caching needs its price

An application that uses `CacheRetention.OneHour` and prices the model from a table does not start without `cacheWrite1hPerMillion`. This holds for
each fallback provider too. See [Model providers](Model-providers).

<!-- snippet-context
import { ModelCost } from "@agboss/core/models";
import { usd } from "@agboss/core/units";
-->

```ts
export const cost = ModelCost.fromPrices({
  "claude-sonnet-4-5": {
    inputPerMillion: usd(3),
    outputPerMillion: usd(15),
    cacheReadPerMillion: usd(0.3),
    cacheWritePerMillion: usd(3.75),
    cacheWrite1hPerMillion: usd(6), // new
  },
});
```

#### Smaller changes

| 0.1.3 | 0.1.4 |
| --- | --- |
| `MAX_DECISION_QUESTIONS` | removed; the framework sets no limit, the provider answers with `DecisionError.InvalidRequest` |
| `[model.unsupported-input]` at the start for a decision model's files | not checked at the start; the provider refuses what it cannot take |
| a Vertex driver with no `credentials` fails for the missing key | it signs in as the workload (`GcpAuth.workloadIdentity()`); `credentials` still works |

#### A knowledge base with no documents fails the step

In 0.1.3 an agent whose knowledge base was never indexed answered without the documents, and nothing said so. Now the step fails with
`StepError.RagIndexEmpty` when the index of the scope holds no documents. A query that matches none of the documents is no failure, as before.

- Run `agboss rag index` for every knowledge base, and for every tenant where its scope is not `Shared`, before you start 0.1.4.
- Where a scope may have no documents yet, such as a new tenant, declare `@Rag({ onEmptyIndex: EmptyIndexPolicy.Continue })`.
- A `RagSource` of your own with an `index` also implements `isEmpty(options)`. Without it the application does not assemble
  (`[rag.empty-check-missing]`).

See [An index with no documents](Knowledge-bases#an-index-with-no-documents).

### Channels and pauses

#### Only an assignee answers

A pause with `assignees` is answered, reassigned or given a new deadline by one of them only (#1520). Anybody else gets
`PauseError.PermissionDenied`, and the pause stays open. 0.1.3 told the assignees to the channel and checked nothing.

A plain text is always a person. Name a group as a group:

```ts no-check: 0.1.3
assign() {
  return ["C0APPROVALS"]; // a Slack channel
}
```

```ts no-check: a fragment
assign() {
  return [{ group: "C0APPROVALS" }];
}
```

| 0.1.3 | 0.1.4 |
| --- | --- |
| `assign()` returns `[]` for nobody in particular | it returns `undefined`; an empty list is an error |
| `assignees: []` in the hold policy's `ask` | leave it out; empty is `[hold-policy.invalid-assignees]` |
| any number of assignees | 1 to 100, each once, all of one organisation |
| `assignees` is a list of texts | a list of `PauseAssignee`: a text, `{ id, orgId? }` or `{ group, orgId? }` |
| an operator answers for somebody else | `{ actor, anyAssignee: true }`, or `--any-assignee` in the CLI |

A target's `permitAnswer` decides alone, as before.

A pause that 0.1.3 opened for a group still has the group's id as a person, so the group cannot answer it (the thread's owner still can, where the owner could before). Find its id and move it:

```sh
agboss pauses list --all-tenants --include-pause-ids
agboss pauses reassign <pauseId> --assignee-group <id> --any-assignee --answered-by <you> --yes
```

See [Pauses](Pauses#who-may-answer-a-pause-that-names-assignees-1520).

#### An answer with an unknown field is refused

A decision with a key that its DTO does not have is `ValidationError.DtoInvalid`, and the pause stays open. 0.1.3 dropped the key. This holds for
`app.resume`, a channel, a `poll()`, an expiry handler's `decide(…)` and the CLI.

```ts no-check: 0.1.3
// "overideInput" is misspelt: 0.1.3 approved the call as it was asked
await app.resume({ pauseId, decision: { approved: true, overideInput: { amountCents: 500 } } }, { actor });
```

Send only the fields of the target's `output`, or `approved`, `reason` and `overrideInput` for a tool approval.

#### A channel listener names its tenant

In an application with a `tenantContext`, a listener that names no tenant does not start: `[channel.tenant-not-named]`. Give the listener its
tenant, or say that it serves all of them. The options are in the README of each channel package.

### CLI, gates and evals

| 0.1.3 | 0.1.4 |
| --- | --- |
| `agboss migrate db` | `agboss db migrate`; the old name works and warns |
| — | new exit codes: 9 (a change sent with `--remote`, outcome unknown) and 10 (`agboss deploy check` could not verify) |
| the global `console` in a component | the warning `[log.raw-console]`; use `StepLogger` ([Observability](Observability)) |
| an intent that names `scope.nodes` covers all nodes | it covers those nodes only: `[eval.intent-scope]` (#1589) |
| an intent signed after the record it covers | refused: `[eval.intent-after-record]`, exit 7 (#1590) |
| `agboss eval shadow-replay` answers any search of a kept record | a search that 0.1.3 recorded is `diverged-boundary`; replay executions that 0.1.4 recorded (#1477) |

- **Build and attest again** (#1461). The build manifest has `formatVersion` 2 and seals the fallback chain of each model. A manifest of 0.1.3 stops the
  start of a profile that the gate attests, and `AGBOSS_UNATTESTED_START_REASON` does not let it through. Run `agboss gate run <trigger>`.
- **Name exact models** (#1461). `agboss gate check` and `agboss gate run` refuse a model named by an alias, a fallback's too: `[model.unpinned-alias]`, exit 7,
  on `protected`, `release` and every trigger with `attest:`. Other triggers warn. Name a dated or versioned model, set the slot's `modelSnapshot`
  (a fallback has none), or allow the alias in `gates.yaml`:

```yaml
models:
  allowUnpinnedAliases:
    - { model: "moonshotai/kimi-k2.6", reason: "the provider names no dated version" }
```

- **Approve the judges and their baselines again** (#1466). The hash a judge is approved under has changed. Run the judge gate and approve;
  `agboss eval status` lists what waits.
- Warnings are errors where your gate says `language: { warnings: error }`. Two are new: `[log.raw-console]` and `[retention.unbounded-storage]`.
- An intent that names `nodes` and covers a record signed before 0.1.4 needs the suite's `target` to be readable. If it is not, sign a new
  intent without `nodes`.
- **An eval suite of a workflow reaches nothing outside the process by default** (#884). A run whose tool, action, MCP server or A2A agent calls out fails
  with `eval.network-blocked`, also when the code catches the error. Give the suite fakes (`sandbox: [FakeBilling]`), a `toolCassette`, or
  `toolEvalMode: ToolEvalMode.Mock` and the cases' `given`. `ToolEvalMode.Live` is the old behaviour; it refuses to repeat an effect
  (`[eval.live-repeats-effect]`). Save the baselines of such suites again.
- **`agboss check` refuses more flows that leave an undoable action open** (#1756). An action with `compensateWith` that can run several times and whose undo
  action a side path runs is `[flow.uncompensated-action]`, or `[flow.uncommitted-action]` with `committedBy`: one visit undoes the newest run only. Run
  the action in a child workflow, leave out that `.onError`, or commit each run before the next one. An action whose `committedBy` names itself or its
  undo action is `[action.self-compensation]`. More than about eleven steps that share one undo action and can each be skipped are
  `[flow.analysis-too-large]` ([Rollback](Rollback)).
- **The undo of a launch branch is checked too** (#1927): `[action.invalid-compensator-input]` refuses a branch of `.inParallel(…)` or `.forEachItem(…)` whose undo
  action needs a value that neither reached the branch nor was returned by it, and any undo that needs a value a failed join may leave out. Read only what is
  there, or declare `optional(…)` on that input of the undo action.
- **Under a locale that sorts unlike English, sign the build again** (#1757). `configHash`, `promptVersion`, `snapshotHash` and `buildId` can move once under
  Danish, Czech, Turkish and others (the list is in the changelog), and with class names beyond ASCII under more. Record the eval baselines and generate the
  observability files again there. Under `C`, `C.UTF-8` and `en_*` only names that English calls equal can change places.
- An eval case can fail now for a tool that was called after a pause's deadline: those calls were in no list before (#886).
- `agboss create` writes `.env` itself, with a random `PII_SECRET` (#998). A script that copies `.env.example` over it must stop, or stored tokens no
  longer match. An existing project is not changed.
- **A project's `.env` sets no `AGBOSS_*` variable**: that prefix is read from the process's own environment only, and `.env` lines with it are ignored
  with a warning. A variable of your application under it (a `secret("AGBOSS_…")` of your own) moves out of the prefix, with the same value, or is set
  in the process.

## What behaves differently

Nothing here breaks your build. Read it before somebody asks why.

**Executions wait where they failed or went on before**

- A call through `Idempotency.sendOnce` or to an A2A agent whose outcome nobody can tell now holds the execution (`effect-outcome-unknown`)
  instead of failing its step: no `.onError` for a wider error, no retry and no undo runs (#1843). Look the call up in the other system, then use
  `app.settleOutboundCall`. To keep the failure, say `onUnknown: "fail"` on the call, or route exactly `OutboundCallError.Unreconciled`
  ([Held executions](Held-executions)).
- A lost connection to the store no longer ends a run as `failed`. The error is `StoreError.Unavailable`, the next holder goes on from the last
  checkpoint (#1609).
- An execution whose stored call cannot be read is held (`checkpoint-unreadable`). Keep `previousPiiSecret` until every call sealed under it is past
  its `ttl` (#1763).
- An execution that has an answer no step takes is held (`answer-not-taken`).
- An execution whose process died three times with nothing finished in between is held (`takeover-limit`), where 0.1.3 started it again without end
  (#1878). Look at the step that `agboss holds list` names, then lift the hold. `@Application({ recovery: { maxTakeovers } })` sets another number, `false`
  no limit.
- `app.cancel` rejects with `ExecutionError.HoldUndoBlocked` when the undo cannot read a stored call. Lift the hold, or cancel again
  ([Held executions](Held-executions)).
- The `ttl` of a hold policy really cancels now, and the undo runs; in 0.1.3 the cancel was always refused. Look at the held runs (`app.listHeld`) before the
  upgrade: those held for longer than the `ttl` are cancelled soon after the start (#1926).
- An undo whose stored input lacks a required value is held (`required-input-missing`), where 0.1.3 ran it with `undefined` (#1757). Check by hand what the
  action did, then stop the execution with `app.stop`.
- Under a locale that sorts unlike English, an execution of 0.1.3 that holds a list of several classes can be held, and its cancel refused with
  `ExecutionError.HoldUndoBlocked`. Let 0.1.3 finish or cancel these before the upgrade, under the locale it had (#1757).
- `app.resume` checks the build of an execution whose thread a newer one waits on: a build that may not continue it is refused with
  `ExecutionError.IncompatibleResume`. With `isAnswerRecorded: true` the answer is kept: do not send it again (#1925).
- The deadline of an execution whose thread a newer one waits on ends it now; in 0.1.3 it never did (#1889).
- A step that failed just before an `Immediate` pause is not run again after `app.unpause`. The execution ends as `failed` (#1700).

- A step that calls `app.unpause` for its own execution gets `PauseError.OwnExecution`. Lift the pause from outside (#1857).

**Tools**

- An `@AfterTool` or `afterAnyTool` hook that throws no longer fails the step. The tool has run, so its answer is withheld: the model reads that,
  the step goes on, and the log has `tool.answer-withheld`. To refuse a call, decide in a `@BeforeTool` or `beforeAnyTool` hook with
  `ToolCallDecision.block(reason)`. To end the run after an answer, call `app.cancel` ([Tools](Tools), #1763).

**Calls to other systems**

- An A2A agent that answers a send with a 4xx may have done the work. The call is now "outcome unknown" and is not sent again blindly; a foreign
  agent's ends as `OutboundCallError.Unreconciled` (#1619).
- The arguments of an MCP call are checked against the server's schema before it is sent (#1843).
- A call of unknown outcome that waits longer than 24 hours is the warning `outbound-call.unsettled`. An operator who has looked it up in the other
  system ends it with `app.settleOutboundCall` or `agboss executions settle-outbound <id>` (#1843).
- `sendOnce` returns an answer that is no JSON as it is. Before, the step failed after the call was made.
- An answer to `app.resume` that ends in a store error may have been recorded all the same. Look at the pause before you ask the person again.
- `app.resume` of an execution that ended meanwhile is `PauseError.Closed`.

**Erasures**

- On SQLite an erasure rewrites the file before it answers `completed`. A file above `SqliteDriver({ maxErasureRewrite })`, 256 MB by default, is not
  rewritten: the erasure then ends as `completed-with-residue` (`agboss erase` exit 4) and says what to run ([Erasure](Erasure#files-of-sqlite)).
- `app.eraseData` and `agboss erase` answer about 30 s later. Give an HTTP client a timeout longer than `undoDrainTimeout` and these 30 s together, and
  finish a rollout before you ask for an erasure (#1689).
- `app.resume`, `app.unpause` and `app.cancel` reject with `ExecutionError.Erased` when the tree is erased while they wait for it.
- An erasure that meets a record it cannot read erases everything else, fails with `StoreError.UnreadableRecord` that names the record, and is tried
  again after 5 minutes, then ever later, up to `maxErasureRetryPause` (6 hours). When you have removed the cause, ask for it again: that runs at once
  (#1400).
- `S3FileRepository` fails the erasure when the bucket only hides what it deletes (S3 Versioning). Keep the files in a bucket that never had versioning on, and
  allow the role to put an object: the erasure asks with an empty one (#1400).

- `eraseData({ actorId })` also removes the `externalRef` of every closed pause that the actor answered or was assigned to. Ask again for an actor that an
  earlier version anonymised (#1867).

**Children on other instances**

- A child workflow stops once its root has ended, and the recovery sweep removes rows that were left behind (#1892).
- A child that waits for its own children leaves its slot to them. An instance claims at most as many children of one depth as it has slots (#1616).
- The process of an `IsolatedWorker` child that hangs is ended and replaced. One that needs more than a minute to start needs
  `isolatedWorker: { startTimeout }` (#1616).
- `app.resume` of an execution that ended long ago rejects at once with `ExecutionError.AlreadyTerminal`; it could wait without end (#1876).

**Models and money**

- More calls are recorded: answers that could not be used, attempts that were billed and made again, providers of a fallback chain that failed
  (#1399). Your spend can look higher for the same traffic, and a budget can be reached earlier.
- A cancel ends the wait before a retry at once, and a cancelled run asks no fallback.
- The metrics of model calls count every call, and have a label of their own for a judge, a router, a PII detector and others instead of `agent`
  (#1691). Check dashboards and alerts that filter by `operation`.

**Personal data**

- Every token of `tokenize()` is a new one. It has 16 hex digits instead of 6 and is bound to its tenant, so one value has another token at another
  tenant. A lookup or a join over tokens that 0.1.3 stored finds nothing until you rebuild it, and a cassette that holds tokens has to be recorded
  again. A paused execution still turns its old tokens back (#1774, #1763).
- The request of a `DecisionModel` in a tool or an action, and the texts of `Embeddings`, go through your PII policies (#1707, #1713). A
  policy that blocks refuses the call with `PiiError.Refused`. A text with a masked value now gives another vector than the one in your index:
  build an index again if such texts are in it.
- A detector of your own that does not answer within 5 seconds refuses the model call with `PiiError.DetectionFailed`. In logs and records the text is
  `<masked: the PII mask failed>`. Set `@PiiPolicy({ timeout })` if yours needs longer (#1685).
- The built-in image redactor covers a larger area around what it finds (#899).

**Files**

- A transcription that was cut fails the step with `StepError.TranscriptionIncomplete`. 0.1.3 gave the agent the part it had. Raise
  `transcriptionMaxTokens` where long files fail (#899). For a file of a tool's result the answer is withheld and the step goes on.

**History and reflection**

- `@Workflow({ historyTtl })` with a duration now works. The first look of the sweep removes the records that are already past it, those that 0.1.3
  wrote included. Raise it, or set `Ttl.Forever`, before you start 0.1.4 if you want to keep them (#1318).
- With `historyTtl: Ttl.None` in an application that sets `retention.executionRecords`, the first look of the sweep removes every ended
  record the workflow still has, those kept before it was switched to `Ttl.None` too. A removed record does not come back.
- Every application now counts its runs for `app.reflection` and `agboss reflect`: numbers and names, no model call. The counters stay for 30 days, the
  samples for 14. `@Application({ reflection: Reflection.disabled() })` turns it off (#1664).

**Answers in free text**

- A `@ToolApproval` without an `input` understands a free-text yes or no. A yes with a condition ("only up to 500") is not understood, and the
  pause stays open (#1656).

**Traces**

- A caller that is no verified `@Mesh` peer no longer becomes the parent of your trace; it is linked. Set `trustIncomingTraceContext: true` on the
  listener to join them, only behind a proxy that you trust ([Tracing](Tracing#one-trace-across-processes-queues-pauses-and-takeovers)).

## A store of your own

This part is only for authors of a store package. Run `storeConformance` first: it has a case for each point below
([Your own store](Your-own-store#prove-it-storeconformance)). "Required" means that the class does not compile without it.

### Methods that are new or changed

| Contract | Required | What it guarantees |
| --- | --- | --- |
| `ExecutionLeaseRepository` | `treeGoneOf(execution)` | says whether a tree was erased or collected, for any execution id of the tree |
| | `isLeaseRemoved(tree)`, with `deleteEndedTreeMetadataBefore` | says that the lease of an ended tree was removed for good, so nobody waits for it. An ended tree with an open pause keeps its lease and its record |
| `ExecutionLeaseRepository` | `beginUndo`, `finishUndo`, `forksOf` | required: an undo is registered under the lease and released, and the forks of a tree are listed |
| | `requestStop`, `clearFrameworkHold`, `latchHoldLift` | `requestStop` answers a boolean; the two others take the epoch of the hold and change nothing when another hold stands |
| `ExecutionRecordRepository` | `completeUnderLease`, `completeUnlessInterrupted(…, lease)` | a run is ended only under the lease that runs it |
| `ExecutionHistoryRepository` | `recordOwedEffects` | keeps what an execution still owes |
| `ChildExecutionQueueRepository` | `findAllByTenantIdAndRootExecutionId` | the children of one tree |
| `OutboundCallRepository`, `FencedEffectRepository` | `markUndoBegun`, `relyOn` | an undo and a replay of one effect cannot both win |
| `OutboundCallRepository` | `findByKeyAndAttemptOwner` | the call of one attempt |
| `ChildExecutionQueueRepository` | `requeueIfClaimed(tenantId, executionId, claimedAt, queuedAt)` | one conditional update: the row is queued again only while it is `running` with this `claimedAt`. Never an insert |
| | `findOpen(limit, after?)` | the ids of the queued and running children of every tenant, a page at a time |
| | `hasClaimable(eligibility?, fairness?)` | whether `claimFirstByStatusQueuedOrderByDepthDesc` with the same arguments would claim a child for this instance now; a read (#1609). The roots of an instance wait only for such a child |
| `RootExecutionQueueRepository` | `claimNextQueued(eligibility?, codecs?, fairness?, refused?)` | the new last argument names roots (`tenantId`, `executionId`) the instance cannot run: the claim skips them, and the later queued roots of their threads, and charges no one for them (#1609). A store that ignores it lets one such root stop the queue |
| `ExecutionRecordRepository` | `appendIfRunAbsent(turn, context?)` | the record of a run is written once, however many instances try |
| | `pruneThreadTurns(tenantId, threadId, limits, compactions?, isPinned?)` | removes the summaries nobody reads and the finished turns past the limits (`turnsPastLimits`), never a running, paused, queued or pinned one, and what hangs on them ([Your own store](Your-own-store#the-limits-of-a-thread-1661)) |
| | `addSummary(summary)` | writes nothing and answers `undefined` when a turn it newly covers is gone or already covered |
| | `before`, `turnNumber` | answer `[]` and 0 for a turn that is gone, they do not throw |
| | `findOpenRootsByThread(tenantId, threadId)` | every queued, running and paused record of the thread that names a run, read without its texts: what a cancel, a stop and a pause find the execution by ([Your own store](Your-own-store#the-open-roots-of-a-thread-findopenrootsbythread-1609)) |
| | `append(turn, context?, expected?)` | refuses the write when the thread's owner is not the `expected` one |
| | `createThread` | compares the workflow too, before it makes a swept thread again |
| `FileRepository` | `deleteFile(file)` | removes one file of one owner; the same id of another owner stays |
| `ExecutionHistoryRepository` | `deleteExpired(cutoff, cutoffsByWorkflow?)`, with `sweepsByWorkflow: true` in `static store` | removes a record past the cutoff of its workflow too. Without it an application with a shorter `historyTtl` is refused, `[store.history-ttl-unsupported]` ([Your own store](Your-own-store#a-history-store-sweeps-by-workflow-1318)) |
| `PausedExecutionRepository` | `save(…)` | keeps a paused run only while its execution has not ended and no newer one rests on the thread, both looked at in its own transaction (`wakeDemandContract`, #1889) |
| | `resolveByTenantIdAndPauseId(…)` | keeps `assigneeGroups` and `assigneeOrgId` as it keeps `assignees`, and compares `seen` |
| `PausePollRepository` | `resolveOnPollByTenantIdAndPauseId(…, actor, seen)` | `seen` is required: an answer does not count when the pause was given to somebody else meanwhile |
| `OutboundCallRepository` | `findByTenantIdAndIdempotencyKey`, `settle`, `pendingSince`, `findAllPendingByCounters` | an operator ends a call of unknown outcome; one of several settlements and attempts wins; application budgets see pending priced calls across all tenants (#1843) |
| | `markPending` with `request` | the request of a new attempt is written over the recorded one; left out, that one stays (#1910) |
| | `markPending` with `cost` | the declared price of a new attempt is written over the recorded one; `null` removes it; left out, that one stays (#1843) |
| `RootExecutionQueueRepository` | `parkByTenantIdAndExecutionId`, `unparkByTenantIdAndExecutionId`, `findParked`, and `parked` in `countByStatus` | a paused root is claimed by nobody and comes back at its place in the order (#1890) |
| `BuildStore` | `forgetExecutionBuilds(trees)` | removes the build identity of ended trees |
| | `ensureSnapshot` | saves a snapshot that is absent, and waits for a sweep that is under way |
| | `sweepSnapshots` | keeps the snapshots that queued and running rows of the root and child queues name |
| | `heartbeatBuild` with `isWorker` | an instance with `isWorker: false` keeps its snapshot alive and is not in `liveBuilds` |

A store that loses a group or an organisation on one of its writes lets anybody answer the pause.

### Contracts that are new

| Contract | Needed for | What it guarantees |
| --- | --- | --- |
| `RootExecutionQueueRepository` | `app.enqueue` | an accepted root is claimed by one worker; one business key is one root; a schedule slot that is taken answers `slot-taken` |
| `ExecutionStreamRepository` | the event stream of an execution | one sequence without gaps per tree, readable from any position |
| `ScheduleRepository` | `@Schedule` | a slot fires once; a claim that was overtaken writes nothing |
| `ReflectionRollupRepository` | `app.reflection`, `scoreSample` | a run is counted once per phase and scored once per judge; nothing of an erased tree is written. What each write must do in one transaction is on [Your own store](Your-own-store#what-must-be-atomic-per-contract) |

### The slot of a schedule

A fire has four steps: `claimDue`, `reserveFire`, the root queue's `enqueue`, `commitEvaluation`. An instance can die between any two of them. These methods make
sure that the slot still fires at most once, and is not lost in silence. Each is one atomic step on the store's own time.

| Method | What it does | What it guarantees |
| --- | --- | --- |
| `ScheduleRepository.reserveFire(claim, fire)` | writes the slot and the execution id before the root is queued, with `skipped` and `next` | the next claimer finishes that slot under that id; a fire that is reserved already stays as it is |
| `ScheduleRepository.giveUpReservation(claim)` | marks the reserved fire as one that never will be, before its execution is cancelled | from then on `reserveFire` refuses that id, and every later claimer can only cancel the execution and commit. The claim goes on and the token does not move. Answers `given-up`, `nothing-reserved` or `claim-lost` |
| `ScheduleRepository.holdReservation(claim)` | leaves the reserved fire of a paused schedule to whoever lifts the pause, and releases the claim | nobody claims the schedule for it until then |
| `ScheduleRepository.nameActive(key, run)` | names a run that no slot started, an operator's, as the schedule's active one | the overlap policy waits for that run too (#1615) |
| `ScheduleRepository.findReservedRoots()` | names the roots of all open reservations, of every application, held ones too | the sweep of the root queue knows which rows to keep |
| `RootExecutionQueueRepository.deleteExpiredBefore(cutoff, kept)` | removes ended rows, but not those of the roots in `kept` | a schedule can still learn that its slot was started. The rows of an erased tree go all the same |
| `RootExecutionQueueRepository.enqueue(root)` | answers `late` when the store's time has reached `enqueueUntil`, and `slot-taken` when another root has the `scheduleSlotKey` | `late` wrote nothing. Read the time inside the transaction, after its locks; the very instant is late already. Compare `enqueueUntil`, do not store it. `slot-taken` names the other root only to its own tenant |
| `RootExecutionQueueRepository.withdrawQueuedByExecutionId(…)` | keeps a row with a `scheduleSlotKey` as `Cancelled`, without its payload | the slot stays taken |

More on [Your own store](Your-own-store).

### A queue that claims fairly

Optional. A queue store that declares `static readonly claimsFairly = true` keeps the turns and the caps of `queueFairness`: the choice of the tenant, the cap
and the tenant's virtual time are one atomic step of the claim. Without it an application with a `tenantContext` starts on your store only with
`balancing: QueueBalancingStrategy.Fifo`. The rules, step by step, and the four contracts are on
[Your own store](Your-own-store#a-queue-that-claims-fairly-1616).

### Rules for every store

- **An erased tree stays erased.** Every write that brings data of a tree looks at the tree's fence row first, in the same transaction: make the row when
  it is absent, lock it by its key alone, then test `erased_at`. Refuse with `ExecutionError.Erased`. This holds for `createThread` and `addSummary`
  with a `rootExecutionId`, `append`, `appendIfRunAbsent`, a pause's `save`, `saveMessageIfAbsent`, `stampExecution` and the queue's `enqueue`.
- **Say what you still hold.** Every store an erasure reaches answers `holdsDataOf(tree)`. Without it the fence rows of the whole application are never
  collected ([Your own store](Your-own-store#ended-trees-fence-rows-holdsdataof-1689)).
- **Say "try again" apart from "refused".** Throw `StoreError.Unavailable` when nothing was changed and the call can be repeated. Never for a write that may have
  been applied ([Your own store](Your-own-store#every-call-is-bounded-928)).
- **A change of the secret.** Look a business key up under both digests, and lock both in one order before you write.
- **Order by number.** Pages of calls and pauses are ordered by the numeric id, not by its text.
- **An unknown hold is a hold.** Read the stored word with `holdReasonOfWord`, and list `HoldReason.Unrecognised` as every word outside `KNOWN_HOLD_WORDS`.
- **An outbound call names an actor.** The store needs `bindActorKeyring` and `anonymiseActor`, or the anonymisation of an actor is refused.
- **Migrations.** A step is `online-safe` or `stop-required`. A `stop-required` step has its own version as `minReaderVersion`; anything else is refused with
  `ConfigError.Option`. Implement `inspectSchema`, or `agboss db status` cannot read your store.

Optional methods, such as `watchAnswered` and `watchQueued`, are on [Your own store](Your-own-store#an-answer-that-wakes-the-workers-1614).

### A channel package of your own

- Record an answer with `app.enqueueResume` and acknowledge at once. `ChannelTransportApp` has no `resume` and no `listPauses` any more.
- Acknowledge with a 2xx what is refused for good. Answer 5xx only when `channelRefusalOf(error, …)` says that a second delivery may pass.
- Say in `verifies` what your channel proves, and give a person's groups with `verifiedActor(actor, { groups })`.
- Call `assertTakesChannelAnswers(app, { isTenantNamed })` when the listener starts.
- `ChannelTransportScope` is gone from the test contracts; `channelTransportContract` has new cases for all of this.
