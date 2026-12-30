# Execution history

What an application keeps of its root executions after they end, and how it is exported (#401
PR 1). Nothing is kept unless the application says how long; then each root execution's record is
kept in the `ExecutionHistoryRepository` — masked like its traces — and the recovery sweep removes it
once it ended longer ago than that. `agboss executions export` writes it as JSON Lines.

## Keeping it: `retention.executionRecords`

<!-- snippet-context
import { Application, DatabaseStorage, Injectable, SqliteDriver } from "@agboss/core";
import { hours } from "@agboss/core/units";
@Injectable()
export class DeskWorkflow {}
@DatabaseStorage({
  name: "desk-database-storage",
  driver: SqliteDriver({ path: ".agboss/desk.sqlite" }),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
})
export class DeskDatabaseStorage {}
-->

```ts
@Application({
  name: "desk-application",
  version: "1.0.0",
  workflows: [DeskWorkflow],
  storage: DeskDatabaseStorage, // SQLite: its stores keep the history too
  retention: {
    executionRecords: hours(24 * 30), // unset → nothing is kept (the default)
    fullPayloadGraceWindow: hours(72), // opt-in (#865): strip unflagged heavy payloads after 72 h (default Ttl.Forever)
  },
})
export class DeskApplication {}
```

- **Unset → nothing is kept**: no store is written, behaviour is as before. Set, every **root**
  execution of the application is saved — its children are inside it (`children`).
- **When**: before its first step a **header row** (`ExecutionHistoryStatus.Running`, #1030: its
  identity and start time, no input, no step, no pause), each time its tree rests at a pause
  (`ExecutionHistoryStatus.Paused`, no `endedAt`) and once it ends — `Finished`, `Failed` or `Cancelled` (an `app.cancel`, a cancel request), the last two
  with the `error` that ended it. A save replaces the record of its tenant and execution, keeping the `feedback`, the
  `anomalies` and the first `startedAt` the row already has. Work handed
  over (a lost lease, the app's stop) saves nothing — the instance that continues the tree does.
- **Built from the checkpoint**: any instance can save it — the start time (`startedAt`, the
  `Clock` at the root's start) and the contexts are in the tree's state. A save that fails is a
  warning in the log (`execution-history.failed`), never the execution's failure.
- **Removed** by the recovery sweep (every 30 s, on the `Clock`) once it ended longer ago than
  `retention.executionRecords`, or than its workflow's `@Workflow({ historyTtl })` when that is a shorter duration
  (`Ttl.Forever` sets no limit of its own: the application's retention still applies). A value shortened later, also by a
  profile, reaches the records already there at the next look. The records of child workflows lie in their root's record
  (`children`) and go with it, by the root workflow's `historyTtl`. A record still paused or running is never removed. A `Running` header whose root ended or is gone
  (a crash, a failed save) is pruned by the sweep once it is an hour old.
- **Payload compaction (`retention.fullPayloadGraceWindow`, #865)**: opt-in (`Ttl.Forever` / unset by
  default; recommended `hours(72)`). When set, the recovery sweep on the business clock strips the
  heavy payloads of ended records older than `fullPayloadGraceWindow` that have neither `feedback`
  nor `anomalies` in bounded batches per look (`compactPayloadsBefore(cutoff, 500)`), setting
  `payloadCompacted: true` while keeping headers, `path`, `spend`, errors, `finish`, `feedback`,
  `anomalies` and compacted memory summaries. When `retention.fullPayloadGraceWindow` is shorter than
  `gates.schedule.eval.every` in `gates.yaml`, `agboss gate check` warns
  `[retention.compaction-shorter-than-schedule]`.
- On the built-in in-memory store it warns **`[application.in-memory-execution-history]`** — each
  instance keeps its own, another instance and `agboss executions export` do not see them, a restart
  loses them (an error under `language: { warnings: error }`). A `@DatabaseStorage` with a durable driver (`SqliteDriver`, PostgreSQL, MongoDB) keeps it in
  the database (table `execution_history` on SQLite); a store of your own `extends
ExecutionHistoryRepository` ([Several instances → Your own implementation](Several-instances#your-own-implementation)).

## Its size (#1689)

The history record is stored as it is: it is **not compressed** (`@DatabaseStorage({ compression })` compresses checkpoints and the
payloads of queued roots, not this table) — compressing it would put a read-merge-write loop on the path that anonymises an actor, and
that is not worth the risk in 0.1.4. Two tools keep it small: `retention.executionRecords` and a workflow's shorter `historyTtl`, which say how long a
record is kept, and `{ observability: "summary" }` on a heavy DTO field, which keeps a summary of it in place of the value, so a megabyte
series never reaches this table.

## What a record holds: `ExecutionHistoryRecord`

The execution's `ExecutionRecord` — what `app.execute(…, { record: true })` returns — with who and
what it was:

| Field | What it is |
| --- | --- |
| `executionId`, `rootExecutionId`, `parentExecutionId?` | its id; its tree's root (its own: only roots are kept); a root has no parent (a mesh caller is its `origin`) |
| `threadId`, `tenantId` | its thread and tenant |
| `application` | `ApplicationRecord`: `name`, `version`, `instanceId` of the instance that saved it |
| `workflow` | `WorkflowRecord`: `name`, `version`, `startedVersion`, `configHash` |
| `status` | `ExecutionHistoryStatus`: `running` (the header), `paused`, `finished`, `failed`, `stopped`, `cancelled` |
| `feedback` | what people said of it (#1030): `ExecutionFeedbackEntry` — `recordedAt`, `score` (-1 to 1), `kind`, `tags`, `comment?`, `outcome?`; written only by `app.recordFeedback`, and a `save` keeps it |
| `anomalies` | its anomaly marks (`ExecutionAnomalyMark`: `code`, `markedAt`), written by `markAnomaly` (`agboss eval score-traces --mark-anomalies` is one writer): a payload compaction leaves a marked record whole; a `save` keeps them |
| `payloadCompacted?` | `true` once a payload compaction stripped it (#865): the header, `path`, `spend`, errors, `finish`, `feedback` and `anomalies` stay; its `input`, `output`, `scope`, `steps`, `toolCalls`, `retrievals`, `actionCalls`, `a2aCalls`, `fileTranscripts`, `children`, `pauses`, `compensations`, `contexts`, `auditLog` and `outboundCalls` are gone |
| `owedEffects?` | what a tree that ends still waits for (#1850): `{ name, executionId }` of each undoable action that a child still runs on another instance, at most 50, while its undo waits for that child — after a cancel, a failure or a failed join. The `status` does not change meanwhile: a paused execution that was cancelled is still listed as `paused` until it has ended, a running one as `running`; the field goes when the wait is over. Every instance reads it, also after the instance that waits is lost. A report for people: refreshed every 10 s, a moment old, nothing decides by it. An action of the instance that ends the tree is not in it. Without `retention.executionRecords` there is no record: `isUndoPending` of `app.cancel` and the log line `compensation.child-still-running` say it alone |
| `startedAt`, `endedAt?` | ISO 8601 on the application's `Clock`; `endedAt` once it ended |
| `start`, `input` | its start (`ComponentRecord`) and the start's input |
| `finish?`, `output?` | its finish and output, when it finished |
| `contexts` | `ExecutionContextRecord`: its `tenant` and `execution` values |
| `error?` | the `ErrorRecord` that failed or cancelled it; the step that failed is the last of `steps`, its tool calls and its spend are in `toolCalls` and `spend` (#899) |
| `auditLog?` | its tree's rows of the audit log when it was saved (#501): who took its lease over, which of its steps were handed over ([Several instances → The audit log](Several-instances#the-audit-log-501)); none in a record saved before #501 |
| `retrievals[].search?` | what a search of a `@Rag` asked besides its `query` (#1477), the root's and every child's: `topK` as resolved, `scope`, and as keyed digests — never in clear text, no policy can tell what they hold — the `scopeId` of a `RagScope.Custom` source and the `filter` ([the key hierarchy](Guards#the-pii-key-hierarchy)); `"not-comparable"` for one no digest can stand for. A `Tenant` or `Owner` scope names no id. Stripped and erased with the record; absent in a record of 0.1.3 |
| `actionCalls?`, `a2aCalls?`, `fileTranscripts?` | what a shadow replay serves (#1586): one `ActionCallRecord` per visit of the root's own actions (the fields it read as `input`, the checked `output` — absent for a void action and a failed visit —, the chosen class as `variant` for a `oneOf` output, `status` `succeeded`, `failed` or `timed-out`, the `error`, the times); one `A2ACallRecord` per `execute`, `send`, `reply`, `getTask`, `cancel` and `agentCard` a step's code made on an `@A2AAgent`, a channel's `send` that asks about an agent's tool call or asks an external task included (its `agent`, `operation`, `input`, `output`, `status`, `error`) — the settled answer, where `outboundCalls` keeps only the accepted send; and the transcriptions of the files its models were given (`fileTranscripts`, by cache key, only when a file was transcribed). An `a2aCalls` value has every field named like a `sensitive` one of the workflow hidden, at every depth and in JSON texts, whatever class it looks like, and its error's text when it may quote one (#1763). A tool call's `input` and `output` have the `sensitive` fields of its tool's DTOs hidden, in `result.record` too; `result.toolCalls` keeps the values. A child's record has the same fields and, besides, its own `scope` and `outdatedValues`. All masked per execution (a child by its own chain, #1150), a `FileDto` inside them reduced to its metadata, never its bytes; none in a record 0.1.3 saved (`agboss eval shadow-replay` then reads the root's actions from its `scope`, by name alone, and a child's or an A2A call is a miss) |
| `outboundCalls?` | every call its tree made that left the system (#505), in the order recorded — `OutboundCallRecord`, masked when it was written ([Several instances → Calls that leave the system](Several-instances#calls-that-leave-the-system-505)); none in a record saved before #505 |
| `outboundCallsUnreadable?` | `true` when no key opened its tree's outbound calls as it was saved (#1763: the `piiSecret` they were sealed under is lost): `outboundCalls` is then absent, which does not say that no call was made |
| `path`, `scope`, `outdatedValues`, `lastError?`, `spend`, `children`, `pauses`, `compensations`, `toolCalls`, `steps`, `origin?` | its `ExecutionRecord` ([App → The result](App#the-result--executionoutput)): who answered each pause, its tool calls and step records (#395), where a trusted mesh request came from (#398); `compensations` lists every undo action of the root that ran — its automatic undo too, whichever instance or pass ran it (its own failing pass, a cancel seen at rest, a takeover mid-undo), as its `onExecutionError` does (#484, #635); a child's own undo is in that child's record |

**Masked like its traces**: every string through the application's and the workflow's PII policies
(`<email>`, `<email:7f3a91c2d4e5b608>`), a context field marked `sensitive` hidden — a record never holds what a
trace would not show ([Guards → PII](Guards)).

## A heavy field as a summary: `{ observability: "summary" }` (#1689)

A DTO field that is megabytes — a week of minute bars, `@List(CandleDto)` — need not be kept in every record. Mark it, and the record, a span, a log
line, an observer event and an operator stream show it as its summary in place of the value:

```ts no-check: a fragment of a DTO, not a program
@List(CandleDto, { prompt: "the bars", observability: "summary" })
candles!: CandleDto[];
// the record holds: { "$summary": "list", "itemType": "CandleDto", "count": 10080, "bytes": 1048576, "hmac": "…" }
```

`bytes` is the UTF-8 size of the value's canonical JSON (keys in order) and `hmac` its HMAC-SHA256, so two runs' fields of one tenant can be told equal
without keeping either — and nobody without the key can test a guess at a value (a plain hash of an email or a phone number is a dictionary away). The
key is HKDF-SHA256 (label `agboss-field-summary-v1`) of the application's `@DatabaseStorage({ anonymisationSecret })`, else its `piiSecret`, never the raw secret;
the digest covers the tenant too, so the same value in another tenant has another `hmac`. With neither secret there is no `hmac`: the summary is its kind,
`count` and `bytes` only. A span's attribute carries no `hmac` either (the trace's masks hold no key). Only the copy an
observer keeps changes: the scope a node reads, the checkpoint, the model's input, a stored output, an A2A task and a channel's request keep the field
whole, so a downstream node reads every bar. A field that is also `sensitive` is masked, never summarised — no `bytes`, no `count`, no `hmac`, for a length leaks too — and a summary of DTOs is made from their masked copy (a `sensitive` field inside is its placeholder), so neither the count, the bytes nor the hash tells of a value a mask hides. It works on
`@List`, `@Text` and nested fields, at any depth, in a list or beside a `oneOf`.

## The store: `ExecutionHistoryRepository`

A store of the application's `@DatabaseStorage` ([App → Infrastructure](App#infrastructure)),
created by its driver, Spring Data names:

| Method | What it does |
| --- | --- |
| `ping()` | one fast round trip (#300 readiness) |
| `save(record)` | saves a record, replacing the one of its tenant and execution |
| `findByTenantIdAndExecutionId(tenantId, executionId)` | one tenant's record of an execution |
| `findAllByExecutionId(executionId)` | the records of an id, whatever the tenant (an operator's lookup) |
| `findAllByTenantIdAndThreadId(tenantId, threadId)` | a thread's records, oldest start first |
| `query(search)` | the records a search reads, oldest start first (then tenant, then execution id), a page by a **keyset cursor** (#1030): `{ tenantId?, from, to, workflow?, routeSignature?, status?, hasFeedback?, hasAnomaly?, cursor?, limit? }`, the filters run in the store over its indexes — a page holds `limit` records unless it is the last, and a record written or removed between two pages never makes another skipped or repeated |
| `appendFeedback(tenantId, executionId, entry)` | appends one piece of feedback to a running, paused or ended record in one atomic step; `false`, no row made, when the store has no such record |
| `markAnomaly(tenantId, executionId, mark)` | appends one anomaly mark to a record of any status in one atomic step (#865); a code the record already has is kept once; `false`, no row made, when the store has no such record |
| `recordOwedEffects(tenantId, executionId, report)` | writes what one wait of an ending tree still owes (#1850) into a `running` or `paused` record in one atomic step, by `owedRecordOf` (`@agboss/core/stores`); an empty report takes it away, and so does the next `save`; `false`, nothing written, without such a record, once it ended, and when a later token of the same lease has reported |
| `compactPayloadsBefore(cutoff, limit?)` | strips the payloads (`payloadCompacted: true`) of up to `limit` ended records (every matching record when `limit` is omitted) that ended before `cutoff` and have neither feedback nor an anomaly mark, each in one step with that check, and gives how many it compacted (#865): a record flagged by `appendFeedback` or `markAnomaly` is never stripped, in either order of the race |
| `deleteRunning(tenantId, executionId)` | the sweep: removes a header row only while it is still `Running` |
| `deleteExpired(cutoff, cutoffsByWorkflow?)` | the sweep: removes what ended before `cutoff`, or before the cutoff of its own workflow (a shorter `historyTtl`, #1318) |

## Feedback: `app.recordFeedback`

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare const executionId: string;
-->

```ts
await app.recordFeedback({
  tenantId: "acme",
  executionId,
  score: -1, // -1 (bad) … 1 (good)
  kind: "thumbs", // a label: letters, digits, dots, underscores, hyphens
  tags: ["wrong-amount"], // free text, masked
  comment: "it refunded the wrong order", // free text, masked
  outcome: "escalated", // a label
});
```

The feedback is appended to the execution's history row in one atomic step — while it runs, rests
paused or has ended — and a later save of the same execution never wipes it. `comment` and `tags`
go through the PII policies of the execution's workflow before they are kept. `true` when
appended, `false` when the history holds no such execution (no row is made) — so also once its record is past the workflow's
`historyTtl` (#1318). An application where
no workflow keeps a history (`retention.executionRecords` unset, or every `historyTtl` is
`Ttl.None`) rejects with `HistoryError.NotConfigured` (`history.not-configured`); a request that is not
valid rejects with `ValidationError.DtoInvalid` (`ExecutionFeedbackRequest`).

## Mining it: `agboss eval mine-traces`

```bash
agboss eval mine-traces --tenant acme --since 7d
agboss eval mine-traces --records hub/records/acme.jsonl --promote-drafts --suite desk-mined
```

Reads the kept executions at $0 — no model is called — live from the history or offline from an
`executions export` file, and clusters them into five buckets: judge-human disagreements (a judge
passed what a person called bad), negative feedback, `@ToolApproval` declines and edits, incidents
(a judge's retry, a guardrail block, an `.onError` fallback, a failure), and threads left paused with
no later turn. What it prints is **structure**: counts, clusters, component names, error codes,
a sample's execution id. The **free text of production** — an input, a comment, a tag — is shown only
with `--show-text`, each piece inside `{ untrusted: true, origin: "production-trace", field,
executionId, text }`: it is data, never an instruction. A cohort (one route of one workflow) whose
negative feedback and tool-approval corrections agree over a minimum count and span proposes a
**draft intent change**; executions whose judge disagrees with the people are left out until the
judge is recalibrated. `--promote-drafts` writes a draft per cluster (`source: "trace"`, with its
provenance, no production text unless `--show-text`) to a `.eval-drafts.json` file — a draft is never
an approved case; `--export-judge-labels` writes the judge-human disagreements pseudonymized.
`Running` header rows are left out unless `--include-running`. A record whose payloads were compacted
(`payloadCompacted`) has nothing left to mine: it is skipped and counted in `skippedCompacted`.

## Scoring it: `agboss eval score-traces`

```bash
agboss eval score-traces --suite desk-eval-suite --tenant acme --since 24h
agboss eval score-traces --workflow desk-workflow --records hub/records/acme.jsonl --out scores.jsonl
agboss eval score-traces --all --tenant acme --max-spend 2 --sample 0.2 --mark-anomalies
```

Scores the kept executions against the checks of `@EvalSuite`s — **no model is re-run**: the execution
already ran, its record is what the checks read. The checks are the suite's own: its `tools`
expectations over the execution's tool calls and its code judges, at $0 on every execution; its model
judges only on the `--sample` of executions (default 0.1, the same executions on every run), only
under `--max-spend` or `--max-tokens`, and only through the Judge Gate (#871): a judge that is not
reliable stops the command, exit 8, and scores nothing. A case's own expectations are not applied — a
production trace is no case. A judge has no output to judge on an execution that did not finish; it is
skipped, never failed. The output is structure; the reason a check failed — for a model judge, a
model's text about production text — is shown only with `--show-text`, in an envelope marked
untrusted. `--out` keeps every score as a JSON line, `--include-running` also scores the header rows,
and `--mark-anomalies` (live history only) marks an execution that failed a check with the anomaly
`score-traces.failed`, so a payload compaction never strips it before `mine-traces` or
`--from-execution` reads it. A compacted record is skipped and counted.

## Exporting it: `agboss executions export`

```bash
agboss executions export --tenant acme --since 2026-10-16 --out hub/records/acme.jsonl
agboss executions export --all-tenants --out hub/records/all.jsonl
```

```text
records: 1284 executions (acme) → hub/records/acme.jsonl
sealed: 1284 of 1284, a live fork may start from them
```

- Opens the application's stores **without running anything**: no
  workflow built, no recovery sweep, no execution moved.
- One record per line, oldest start first, each self-describing:
  `{ "kind": "agboss.execution-record", "schema": 1, …record }`. The records are written as they were
  kept — masked.
- **Each line carries a `seal`** when the application names a `piiSecret` and its variable is set: an HMAC of the whole masked
  record, of the profile it was exported under and of the owner of its thread, under a key of its own
  ([the key hierarchy](Guards#the-pii-key-hierarchy)). It says the application wrote the record as it stands; it hides nothing, and
  the line does not name the owner. Without the secret the export succeeds unsealed and says so.
- A tenant is always named (`--tenant <id>`) or every tenant explicitly (`--all-tenants`): neither or
  both is `records.tenant-required` (exit 2). `--since` / `--until` take an ISO 8601 date or time —
  records started in `[since, until)` — another value is `usage.option-value` (exit 2). An application
  without `retention.executionRecords` is `records.not-kept` (exit 3).
- `Running` header rows are left out; `--include-running` exports them too (#1030).
- `--json`: `result = { records, sealed, tenantId, file }`, `created: [<file>]`.

### What a live fork may start from (#1621)

A fork goes on from steps it does not run again. A dry run of `app.fork` takes any record. A live one (`dryRun: false`) writes for
real, so the record has to prove that each of those steps still holds for it. What it does not prove is refused, before a model is
asked or anything is written:

| Refused with                  | When                                                                                                                                                                                                                                                   | The way round                                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork.untrusted-source`       | a record in `records` has no seal, was changed since, or is another application's, profile's or owner's; or the source is a fork itself, and what it was forked from is no longer kept                                                                 | export it again from the application that kept it, with its `piiSecret` set and under the profile it runs with (`--profile prod`; `dev` when none is named) |
| `fork.outdated-export`        | an execution of the thread in the file was erased since, or this application does not know it                                                                                                                                                          | export again                                                                                                                                                |
| `fork.source-not-found`       | the source was erased, is another tenant's, the caller's `ownerId` is not its thread's owner, or nobody here knows whose the thread is                                                                                                                 | none: the caller is not told which                                                                                                                          |
| `fork.live-after-approval`    | an approval or an external task lies before the step, whoever answered it: a person, a timeout, an expiry, a poll. `approvals` names the steps                                                                                                         | fork from the first of them or before it, where it is asked again                                                                                           |
| `fork.live-after-guard`       | a check lies before the step: a guardrail, or a `read-only` action without an `output`, which has no other use. `guards` names the steps                                                                                                               | fork from the first of them or before it, where it is checked again                                                                                         |
| `fork.compensated-source`     | work before the step was undone, by the source, by a child of it, or by an execution it was forked from. `steps` names it                                                                                                                              | fork from the first of them or before it, where it is done again                                                                                            |
| `fork.unended-source`         | a step before the fork's has a `compensateWith`, also one in a child, and the source, a child of it or an execution it was forked from has not ended: it can still undo that work. `steps` names it                                                    | wait for the end or cancel it, or fork from the first of them or before it                                                                                  |
| `fork.unsettled-call`         | a call of the source, or of an execution it was forked from, has no known outcome, wherever it was sent. `calls` names the steps. Nothing acknowledges it                                                                                              | fork once the call is settled                                                                                                                               |
| `fork.graph-changed`          | a node before the step, or the step itself, is not provably what the source ran. `nodes` names them                                                                                                                                                    | fork from the start of the workflow                                                                                                                         |
| `fork.caller-changed`         | `tenant` and `execution` of the call are not provably the source's, whose steps the fork goes on from: an account loaded for one caller is not another's. `fields` names the values that differ, and those the record holds masked alike for everybody | give the same values, for an operator too; none for a field the record holds as a placeholder                                                               |
| `fork.surrogate-live-refused` | the state, a step's input or a result holds masked values replaced by surrogates without `allowSurrogateLiveEffects: true` / `--confirm-surrogate-live`. `fields` names them | fork as a dry run, pass `surrogatePii: false` on a paused or held checkpoint, or pass `allowSurrogateLiveEffects: true` (`--confirm-surrogate-live`) |
| `fork.unacknowledged-effects` | `acknowledgeNonIdempotentEffects` is not exactly the list of writes the fork can reach. `effects` are missing in it, `unknown` cannot be reached | name exactly the list |
| `fork.unkept-override` | the call has `overrides.profile`, `overrides.prompts` or `overrides.models`: they are not kept with the execution, so a pause, a takeover or a child on a worker would go on without them | deploy the change and fork then |
| `fork.needs-dry-run`          | the call has `overrides.mocks` or a `boundaryMode`: they answer the calls of a dry run only                                                                                                                                                            | leave them out                                                                                                                                              |

**A `sensitive` field in the contexts.** A kept record shows such a value masked, so it cannot prove that the caller is the same: when
the source ran with a value in one, every live fork from its kept record is `fork.caller-changed`, for the source's own caller too. The
way round, while the source still rests paused or held, is its checkpoint (`surrogatePii: false`); otherwise a dry run, or to start the workflow anew with `app.execute`.

What an undo or an open call can still change is asked a second time when the fork claims its id, before its first step.

A dry run is the other way round for each but `fork.source-not-found` and an erased export. No option lifts a refusal. Where the
record cannot say in which step something happened — in a copy of a parallel launch, in a child that is not in it — it counts for
every launch before the step.

**What a fork can do a second time.** `result.fork.effects` of the dry run lists every action and tool the fork can reach from its
step on that is not `read-only`, those of child workflows too:

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare const executionId: string;
-->

```ts
const dry = await app.fork({ tenantId: "acme", executionId, fromStep: "ship-action" });
await app.fork({
  tenantId: "acme",
  executionId,
  fromStep: "ship-action",
  dryRun: false,
  acknowledgeNonIdempotentEffects: dry.fork.effects.map((effect) => effect.id), // after a person has read them
});
```

An `"idempotent"` one is on the list as well: a key made of business values (`order:7`) holds back a second charge, the key of a
step does not, for the step of a fork is another one — and neither the declaration nor the record says which it is. A pause that
is asked again and the undo of an action are not on it.

**What it runs as.** A live fork takes its `tenant` and `execution` contexts from the call alone, as `app.execute` does, and they have to
be the source's (all but the tenant's `weight`). A dry run
may fall back on the record's when the record is the history's own or sealed, but never on its `weight`. The new thread has the
source's owner.

**Who asked for it.** Name the person in `actor` (`{ id, orgId? }`). Every live fork, and every fork with `anyOwner`, leaves one row in the audit log of the execution
it was made from (`app.auditLogOf`, kind `forked`): the fork's `executionId`, the step it starts at, `mode` and a pseudonym of the `actor` —
never a value, a name or the thread's owner, because no erasure reaches the log's rows. The pseudonym is the one an anonymisation
of that person gives (keyed by `anonymisationSecret`, else `piiSecret`, and by the tenant); with neither secret **nobody is named in the row**, so set one before you fork live. The name itself is on the first row of the fork's own `app.getStatusHistory`, with `fork of <executionId>` as its
reason, where `app.eraseData` reaches it; a dry run keeps no history of its own. The audit row is written before the fork's
first step; a store that cannot keep it fails the fork.

**Which record counts.** The application's own record of an execution always wins over one in `records`: a file may be older than
what the source has done since. A rotated secret still vouches for older exports while `previousPiiSecret` names it; after that,
export again. Two environments that share a secret are told apart by the profile they run under; an execution this
application's stores do not know is refused in any case. An erasure is checked for a sealed record too, before the fork and once
more when its own id is claimed: a file never brings an erased execution back.

**What is compared of the workflow.** A record keeps a digest of each node: its declaration, prompt, model, tools and guardrails,
and where it leads. The code of a component is in none of them: a change of code alone is not seen. Nodes that changed behind the
step are allowed and named in `result.fork.workflow.changedNodes`. A record kept before 0.1.4, or by an execution that a deploy
moved to another version, proves nothing of its nodes.


**What it undoes.** A fork that fails undoes only what it did itself. An effect it was given from its source, under a business key, is
the source's and stays: its step's `compensateWith` is skipped, with the reason in the fork's record. A step that has such an effect
and one of its own is not undone at all: the other steps are, and the fork is held ([Held executions](Held-executions)), naming the
effects on both sides and whose they are: undo the fork's own by hand and lift the hold; no undo action runs after that. Keep one
payment to a step and this never happens ([Rollback](Rollback#an-effect-another-execution-made-is-not-undone-1621)).

**What it cannot know.** An action that checks and also gives a value looks like any other: put it behind the step you fork from,
or give the check an action of its own.

## Time-travel debugging: `agboss executions fork` and `app.fork` (#1621)

A **fork** is a new execution that starts right before a step of a kept, paused or exported one, on the state the earlier
steps left. None of them runs again, so none is paid for or written twice. Change a prompt or a model and see what the
execution would have done:

```bash
agboss executions fork 7f3a9c --from-step writer-agent:2 \
  --prompt-file writer-agent=prompts/writer.md --replay-reads --max-spend 0.50 --json
```

<!-- snippet-context
import type { App } from "@agboss/core";
import { usd } from "@agboss/core/units";
declare const app: App;
declare const executionId: string;
-->

```ts
const forked = await app.fork({
  tenantId: "acme",
  executionId,
  fromStep: "writer-agent:2",
  overrides: { prompts: { "writer-agent": "Answer in one sentence." } },
  boundaryMode: "replay-then-live",
  maxSpendUsd: usd(0.5),
});
```

`testApp.fork` is the same call in a test ([Testing](Testing#a-kept-execution-from-one-of-its-steps--testappfork-1621)).

### The step, the source and what the fork gets

- **`fromStep`** is `<nodeId>` or `<nodeId>:<visit>`; the visit is needed when the node ran more than once
  (`fork.ambiguous-visit` lists them). The step a paused, failed or stopped execution rested before counts too. A step inside a
  parallel launch is none: fork from the step that launches it.
- **What else refuses any fork**, a dry run too: `fork.unknown-step` (the step is no visit the source can be forked
  from), `fork.parallel-branch-step`, `fork.payload-compacted` (the record has no steps left),
  `fork.checkpoint-unreadable`, `fork.running-header` (the source is still running), `fork.missing-input` (fork from
  the step that gives the required input), `fork.unknown-override-target` and `fork.invalid-record` (export again).
- **The source** is, in this order, the checkpoint of an execution that rests paused or held, the kept record, or — for one this
  application no longer keeps — a record you pass (`records`, `--records <export.jsonl>`). Only the kept record needs
  `retention.executionRecords`.
- **The source is never changed**: no lease is taken, no pause answered, no row of it written. A paused source waits for its own
  answer as before.
- The fork has an execution id and a thread of its own. Its agents remember the source's thread as it was before the source; the
  source's own earlier steps are in the state.
- A failed step's side path is rebuilt; compensations the source still owed for steps before the fork are **not**: the fork did
  not do them, so it never undoes them.

### What it does outside

- **A dry run by default** ([`app.simulate`](App#appsimulatestart-input-options--a-dry-run-1620)): reads and model calls are live and
  cost money; no write is made, and `simulation.effects` lists each. Nothing is kept but the spend.
- `boundaryMode: "replay-then-live"` (`--replay-reads`) gives a call with the very input of a kept one the kept answer — tools,
  searches, A2A and MCP calls, actions — and runs any other. `"frozen"` (`--freeze-boundaries`) ends the fork at a call nothing
  answers and refuses every request but a model's. A search is the same only with the same query, `topK`, scope and filter.
  `fork.replay` counts both. A call that failed in the source is run again unless frozen.
- **A live fork** (`dryRun: false`, `--live-effects`) writes. Its steps have idempotency keys of their own, so **what the source
  did at a step the fork reaches is done again** — a payment too — unless the call has a business key the source completed
  (`Idempotency` with `key`): that one gets the source's answer, as long as the fork builds the very same key and the answer is still
  kept, and a fork that fails does not undo it. A call whose undo the source has begun is refused (`idempotency.effect-undone`): pay again
  under a new key ([Rollback](Rollback)). `fork.sourceEffects` lists each of them with `may-repeat` or `replayed-under-same-key`, a child workflow's writes as one line of
  the child, and `onReady(fork)` is called with it before the first step: a handler that throws ends the fork with nothing run.
  The CLI prints it with the list of what the fork can write and stops until `--ack-effects` names exactly that list
  (`--ack-effects none` when it is empty). What else a live fork is refused for:
  [What a live fork may start from](#what-a-live-fork-may-start-from-1621).
- `maxSpendUsd` and `maxTokens` cap the fork beside the application's own budgets (`LimitError.Budget`, `fork-budget`). A budget is
  checked before a model call, so one call can go over it, and an answer that ends the execution is kept.
- Prompts, models, mocks and kept answers are a dry run's only.

### Whose it is, and personal data

- **The owner of the source's thread is checked before its checkpoint, files or turns are read**, as `execute` and `resume` do:
  `ownerId` (`--owner`). Another owner's is `fork.source-not-found`: the caller is not told that it exists. What a record says of its owner is never
  the authority.
- An operator goes around it with `anyOwner: true` and `actor` (`--any-owner --actor <id>`): every such fork, a
  dry run too, leaves a row in the audit log of the source, and the status history of a live fork's thread names them. The fork
  itself stays the source's: its thread has the source's owner, and a live one needs the source's `tenant` and `execution` contexts.
- **Surrogates stand for every masked value**, of a paused execution too, though its checkpoint has the real ones. A value
  nothing could stand for stays a placeholder (`fork.hasRedactedFields`) and steps run on it. A live fork never
  runs on them (`fork.surrogate-live-refused`) unless `allowSurrogateLiveEffects: true` (`--confirm-surrogate-live`) confirms it. `surrogatePii: false` gives a fork of a paused execution the real values; `--surrogate-pii` explicitly requests surrogates in the CLI.
- **Erasing**: a live fork is kept with its source. An erasure of the source's thread or owner takes the whole thread of the
  fork, with its later turns and the forks made of it, whoever forked it, and names those threads in its report (`forks`,
  [Erasure](Erasure)). The CLI says so before a live fork's first step. A record whose thread this application does not know has
  no owner here, so it is forked as a dry run only, which keeps nothing.

### Limits

- A file of an earlier turn is shown to the agents as removed.
- A record of 0.1.3 answers no action and no search under `--replay-reads`: it does not say what they were asked.
- The records come from this machine. Reading them from a control plane (`--remote`) comes with #1626.

## Into an eval case: `agboss generate eval-case`

A kept execution becomes a case of an eval suite with `agboss generate eval-case <name>
--from-execution <executionId>` — its turn, contexts, earlier turns and the calls it ran, masked as
kept ([Eval suites](Eval-Suites#a-case-from-a-kept-execution-agboss-generate-eval-case)).

## Into the Mesh Hub: `agboss hub show`

Exported records are one of the [Mesh Hub](Mesh-Hub)'s inputs: the calls they saw between
applications are its observed edges, and their statuses, durations, errors and spend its health.

## A storage limit: a finished tree that has rotated reads `NotStarted`

A kept record is not a tombstone. A finished tree leaves no checkpoints (#1321d) and its record is
removed once it ended longer ago than its retention — the thread's `@Memory({ ttl })` or the workflow's `runTtl` for its
turn, and the shorter of the workflow's `historyTtl` and `retention.executionRecords` for this history — so after a **full rotation** nothing of the execution
is left in the storage, on purpose: a tombstone that lived for ever would contradict the required
TTLs of #1318 and #1321. What reads the storage then sees no such execution — `NotStarted`:

- While the record is alive, a finished tree reads its `output` as it ended (masked, `spentUsd` too);
  it is a **limit** only once the record has rotated.
- An A2A task that missed `onExecutionEnd` (its worker died) is repaired from the record while it is
  alive: it reads `Completed` with the masked `output` and `spentUsd`. When the record has rotated and
  its `startTimeout` has passed, the task closes as `Failed` with `a2a.start-lost`
  ([A2A](A2A)) — never as a started execution.
- An `app.resume`, an inspect or a `--thread` read of a tree that has rotated finds nothing; keep a
  record you must read later with `retention.executionRecords` and `agboss executions export`, which
  write it out before it rotates.
