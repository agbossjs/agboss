# ADR-0043: Resume across a deployment is a proof between two snapshots

Status: accepted (#1465; #1453 decisions 4, 14, 15, 19, 25, 33, 44, 51, 60 and 69). Builds on ADR-0040 (the hold), ADR-0042
(the manifest, `buildId`) and ADR-0039 (the compatibility layer, `check --against`). Replaces the resume part of #996
(`topologyHash`).

## Context

Forty executions wait at an approval and a deployment changes one sentence of a prompt. `configHash` changed, so every
answer was refused (`ExecutionError.IncompatibleResume`) until the project wrote a resume policy of its own, and recovery
left a root written under another configuration to "a compatible instance" that might no longer exist. One hash per
workflow is also too coarse: an agent added on another route changes it and strands every pause again. Three questions
were open: what makes two builds compatible for an execution resting at one node; where the old build's facts come from
when the repository, CI and the old process are gone; and what happens to an execution no live build can continue.

## Decision

1. **Compatibility is a relation between two resume snapshots, never the equality of a hash.** The relation answers, for a
   resting point (a workflow and a node — a pause target, or any step for recovery): may an execution written under build
   A continue under build B. It starts the path-scope analysis in mid-path, from the scopes A held at the node, over B's
   graph, and checks every persisted channel (below). Schemas are compared structurally, as `check --federation` compares
   them (`schema-compat`): an equal `schemaHash` is only the fast path. The result is a list of problems by node and field
   path (`[resume.incompatible-answer]`, `[resume.incompatible-compensation]`, `[resume.node-removed]`, …); none is
   compatible. Nothing but the two snapshots is read: the same function serves the CLI before a deployment, the running
   build at an answer, and a test.
2. **The snapshot is part of `describe --json`.** `snapshotFormatVersion: 2` and a per-workflow `resumeContracts` encode the
   six channels; `snapshotHash` is the hash of the contracts of every workflow and nothing else. It does not contain
   `configHash`, a prompt's text or a model, so a prompt edit keeps it and an added agent on another route changes it
   without stranding anyone: the relation, not the hash, decides. It holds shapes, names and counts — never a value or a key
   (the data map of #1470 says the store holds no personal data).
3. **The six persisted channels** (#1453, decision 44), each a field of `resumeContracts`, each with a code:
   1. *Path scope*: the values by their DTO schemas (`[resume.incompatible-scope]`, `[resume.missing-value]` for a read the
      checkpoint and the steps on the way cannot provide), the answer DTO of a pause target and the removal of a required field
      of it (`[resume.incompatible-answer]`: a channel built for the old shape still sends the field), and the open undo
      entries with the snapshots their undo reads (`[resume.incompatible-compensation]`: the undo is the same action, its
      committer the same, and it reads only slots the entry holds).
   2. *In-loop `AgentLoopState`*: the input schema of every tool a call may be in flight to (`prepared.args`, `ToolTask`),
      and `answeredWith` — the variants an answer was given with — **by name**: the checkpoint holds the answer tool's name,
      never a position, so a reordered or extended `oneOf` still reads it (`[resume.incompatible-agent-loop]`). This changes
      the checkpoint of an agent loop in 0.1.2 (clean slate, decision 24).
   3. *`ExecutionState.contexts`*: the schemas of the tenant's and the execution's context (`[resume.incompatible-context]`).
   4. *Open launches and quorums*: the branches **in the order a ticket indexes them**, the quorum and the arbiter of every
      launch the node is inside (`[resume.incompatible-launch]`); a branch added or moved is a change of identity.
   5. *Routing, error and child-finish contracts*: the `.onError` side path the node is on, the routes of a router, the DTOs a
      child workflow's finishes give (`[resume.incompatible-routing]`).
   6. *PII policy and ceilings*: the policies at the model of the node or of a node after it — a hash of their rules,
      files action and model — and what the workflow, and the tree's root above it, hands down to the children it
      launches (#1150), changed, dropped or added (`[resume.pii-policy-changed]`), and a ceiling lower than one the execution may already be past — `maxSteps`,
      `maxDepth`, `maxVisits`, `maxModelCalls`, `maxToolCalls`, or one set where there was none (`[resume.tightened-limit]`).
   The run-time backstop of ADR-0040 (`assertRestoredValuesFit`) checks the values of channel 1 as they are read; the relation
   decides before anything is read.
4. **A renamed node is a removed one.** The name is the identity in a checkpoint, in the records and in a step's idempotency
   key; nothing maps an old name to a new one, because a mapping would be the one place an effect could happen twice. The
   check names the node and how many executions rest there; a deployment made anyway leaves them held (decision 19).
5. **Three identities, three jobs** (decision 51). `buildId` (the manifest hash, ADR-0042) is the build of the process;
   `snapshotHash` (here) says what compatibility facts it carries, shared by every build that differs only in prompts and
   code; `configHash` stays per workflow. Compatibility is the relation; **ordering is `buildSequence`**.
6. **The store keeps what the relation needs** (decisions 25, 33, 60, 69). Two tables replace `agboss_config_versions`:
   `agboss_snapshots (application_name, snapshot_hash, snapshot_format_version, payload_json)` — each snapshot once —
   and `agboss_builds (application_name, build_id, snapshot_hash, build_sequence, snapshot_format_version, registered_at, workflow_configs)` — `workflow_configs` is each workflow's `(version, configHash)`, where the drift warning of a version changed without a bump is read —
   (with `agboss_build_instances`, the liveness rows) — a
   **monotonic `buildSequence` per `buildId`**, so a prompt edit that keeps `snapshotHash` still ranks higher. An explicit
   rollback (`agboss snapshots activate --build <buildId>`, `app.activateBuild`) moves that build's sequence to `MAX + 1`
   (a build the application never registered is `snapshots.unknown-build`; `--dry-run` says the rank it would take);
   the heartbeat returns the live sequence to a running pod. A build writes its snapshot once, at start; each root execution names the identity
   of the build that **started** it and of the build that **took it last** (a start, an answer, a recovery) —
   `started…`, `latest…`, `unattestedReason?` — in `agboss_execution_builds`, beside the record and keyed by it (the
   record's own row is not changed; the stamp moves up only: `UPDATE … WHERE latest_build_sequence <= $rank`; a recovery
   and an expiry write it only once they hold the execution's lease, deciding again there, so a build that lost the lease is not the last one, #1614; an answer is checked before it is accepted, and the build is written when the answer is taken under the lease; a recorded answer that does not fit the taker's own form, an unknown field included, is taken by no pass of that build and waits for one it fits, and a queued child whose claimer cannot use it is queued again for the holder's own snapshot alone; `app.unpause` makes the same check under the lease, before it lifts anything); a
   queued child keeps `(buildId, snapshotHash, buildSequence, entryKey)`. Without a recorded build, or with that of
   another application name, the 0.1.1 rule applies (the same `configHash`, else the project's policy), which only
   ever refuses more. A snapshot is removed only when no live build, no running, paused or
   held execution and no queued child names it, serialised against a start the way `deleteIdleThreads` is.
7. **Who may continue what** (decision 44). A worker takes or answers an execution, recovers it, or claims a queued child
   only when **(a)** its build is proven compatible (identity, same snapshot, or the relation at the resting node) **and**
   **(b)** `target.buildSequence >= execution.latestBuildSequence`. An older build in a rolling deployment never steals or
   downgrades an execution that a newer one touched, even when the two are schema-compatible (a prompt edit). When
   `target.buildSequence` is lower, the worker refreshes its sequence from the store once per five seconds before refusing,
   so a rollback takes effect before the heartbeat. A snapshot of a format higher than the worker reads
   (`snapshotFormatVersion`) is left unclaimed and unheld for a newer build, with a throttled
   `[resume.newer-snapshot-format]`. The claim of a queued child is atomic: the worker computes its compatible
   `(snapshotHash, entryKey)` allowlist in TypeScript against the store (cached per build, refreshed on start and on an
   unknown hash) and passes it, with its `buildSequence`, into the store's single claim (staged: see below).
8. **The default is "continue when proven compatible, refuse otherwise".** `onIncompatibleResume` stays the project's word for
   the refused cases and sees the problems. A refused answer leaves the pause pending (`ExecutionError.IncompatibleResume`
   naming the node and the reasons, never a value); an execution that fails the relation at recovery is left to a compatible
   instance and reported.
9. **An execution no live build can continue is held, not stranded** (decisions 14, 15, 33, 60, 69). Every instance renews a
   liveness row `(applicationName, instanceId, buildId, snapshotHash)` every `heartbeatInterval` (30 s) with a
   TTL of five intervals (150 s), and removes it when it stops, so the old build of a deployment is dead at once and not
   after the TTL; the rank is read from `agboss_builds`, so a rollback shows in the next beat. Liveness is per **application**, so a shared database and an `IsolatedWorker` never read another
   application's rows. While one live build can continue an execution, nothing is held for incompatibility. Once none can, an
   indexed sweep over resting executions `(application_name, status, latest_snapshot_hash, latest_build_sequence)` holds
   those whose snapshot is not among the compatible ones or whose sequence is above the highest live compatible one —
   **before** their pause deadlines expire — with `HoldReason.NoCompatibleBuild` (ADR-0040's slot, list, gauge and
   commands); `ExpiryLook` holds instead of firing `onExpired` when no live build can continue the pause. `agboss holds lift`
   and `app.liftHold` refuse (`hold.lift-refused`, the hold stands) when the lifting build's rank, read from the store now, is below that of the build that took the execution last, and tell the operator to
   `agboss snapshots activate --build <v1>` first. `scaleToZero: true` suppresses self-holding only for the highest active
   sequence while no instance is live; once a newer incompatible build registers, the waking build holds what it cannot
   continue before it can expire.
10. **Before a deployment, at no cost.** `agboss snapshots export` (and `app.exportLiveSnapshots()`) writes the snapshots the
    store holds — each with its builds (`buildId`, rank, whether an instance is alive: what `activate --build` is given) and
    the number of executions resting at each point; with `--json` the envelope's `result` is the file; `agboss check --against <file>` reads them, so the
    check runs against what production holds, not against the last release, and names every resting point the new build cannot
    continue with its reason and its count. The relation needs no repository and no CI artifact at run time. Both commands
    start the application the way `agboss run` does but register no build, hold nothing and sweep nothing: the checkout an
    operator runs them from takes no rank (`registersBuild: false`, internal). Having no rank, such an instance fails closed: it
    starts no recovery sweep, pause timer or queue claim, refuses `execute` and `resume` (`ApplicationStoppingError`), and the
    gate refuses (`[resume.build-unregistered]`) rather than skips when a build has no registered rank.

## Staged

Core, the in-memory store, SQLite, `agboss snapshots export | activate`, `app.exportLiveSnapshots()`,
`app.activateBuild()`, the metric `agboss.instance.resume.skipped_newer_format` (Prometheus
`agboss_instance_resume_skipped_newer_format_total`, one per execution left to a newer build; the log line stays
throttled), the metric `agboss.instance.resume.skipped_answer` (#1614), the claim of a queued child by the allowlist and the rank, `@Application({ deployment })` with the
`scaleToZero` rule, the `ReminderLook` guard and the removal of `agboss_config_versions` land with this ADR.

**The claim of a queued child** (decision 125). A child a parent queues keeps `(buildId, snapshotHash, buildSequence,
entryKey)`, `entryKey = "${rootWorkflow}:${parentWorkflow}:${launchingNode}"` — the root is in it so that what the root hands
down is unambiguous when two roots share a sub-workflow. The claiming build allows an entry of a stored snapshot when its own
snapshot has no problem in the relation at **two** points, both read with the tree's root: the launching node of the parent
(its outputs, contexts, what is handed down) and each start of the child (its input, the child's existence, policies and
ceilings). The store's single claim takes a child only when `(snapshot_hash, entry_key)` is among the allowed pairs and
`build_sequence <= the claimer's`; the same filter holds for the isolated-worker listing and claim. A row with no snapshot
hash is claimed as before; one that names a snapshot but no rank or entry is not (fail closed). The allowlist is read at most
every five seconds and per snapshot once.

**`@Application({ deployment })`** (`heartbeatInterval`, `livenessTtl`, `scaleToZero`, `allowScaledToZeroOlderBuilds`).
With `scaleToZero` the builds look leaves alone (1) what rests under the highest registered build while no instance at or
above its rank is alive — it is asleep, not dead —, and (2) what an older build left until the build that looks has been
registered for `livenessTtl` (`agboss_builds.registered_at`), or for good with `allowScaledToZeroOlderBuilds`. The hold of the
expiry look and the recovery follows the builds look; `app.resume` never holds by itself (decision 121): a pause that rests
under a build no live build can continue stays pending until the look holds it.

**`agboss_config_versions`** is gone: `agboss_builds.workflow_configs` keeps each workflow's `(version, configHash)` and
`registerBuild` answers the drift (the same version another build registered with another hash), which is the start warning.

The PostgreSQL, MySQL and MongoDB stores keep the builds too; Redis keeps no execution records.

The `PollLook` guard (#1492) lands with the poll of a channel: a poll asks an external system on behalf of an execution, so it
is claimed only by a build that may continue that execution — the resume gate's question without its stamp
(`mayContinue`: the same snapshot, no problem in the relation at the resting node, a rank not below that of the build that
took the execution last, a build that registered) — and never takes it: an old or incompatible instance of a rolling
deployment does not poll for a pause it could not continue, and the build that can does ([Pauses → poll](Pauses#asking-the-system-instead-of-waiting-for-it-poll-1492)).

## What it can see, and what it cannot

- It sees the **shape** of what a checkpoint holds, not the meaning of code: a changed `execute` body with the same DTOs is
  compatible; the manifest shows that the code changed.
- The mid-path analysis does not run the outdating cascade of #271 (a value built from a slot that a later write renews).
  The new build's own assembly proves its paths from a start; the walk adds only what the old checkpoint holds.
- A scope with more than 64 distinct states at a node is kept as one (`current` where every state holds the slot, else
  `maybe`): coarser, never more permissive.
- A ceiling is compared by its limit, not by the counter an execution has reached: a tighter `maxVisits` strands the
  executions resting at or before the node although few would reach it. The project's `onIncompatibleResume` decides those.
- No automatic migration of state, no mapping of renamed nodes, no continuation of an execution whose resting node was
  removed or whose answer contract changed incompatibly.

## One order of names (#1757)

Hashes (`configHash`, the snapshot's hash, `buildId`) and names stored in a checkpoint (`list:oneOf(ADto,BDto)`) rest on
sorted names. They are sorted in one English order (`byName`, `src/core/order.ts`), whatever the locale of the process, so
one build signed, started and continued under several locales is one build. Up to 0.1.3 the locale of the process decided.

Nothing moves for a process that ran under an English-like locale (`LANG` unset, `C`, `C.UTF-8`, `en_*` and every other that
sorts the names in use as English does), with one exception: names that English calls equal, such as `é` written in two ways,
kept the order they were declared in and are ordered by code units now. Plain ASCII names sort differently in Danish, Norwegian,
Czech, Slovak, Hungarian, Croatian, Bosnian, Turkish, the Baltic languages and some others; class names with other letters
also in Swedish, Finnish, Polish, Spanish, the Cyrillic locales and more. There `configHash`, `promptVersion`, the snapshot's hash
and `buildId` can move once, to the values every other locale has:

| Who still sees a change | What happens |
| --- | --- |
| A paused execution | Another snapshot hash is no refusal: the relation above decides, at the node it rests at |
| A paused execution that holds a list of several classes whose names sort differently | Refused with `[resume.missing-value]` and held, also where the list is optional. Held by a parent while a child is paused: the child goes on, and the parent is held (`required-input-missing`) at the node that reads the list; nobody is asked for it, also with the ask for missing inputs on |
| A cancel of an execution whose undo reads such a list | `ExecutionError.HoldUndoBlocked`: the tree is held, the undo not run |
| An execution taken over while it rests at the launch of a child with several outputs whose names sort differently | Held with `[resume.incompatible-routing]`; one that is paused inside such a child continues |
| A store of your own without `registerBuild` | It compares `configHash`: refused, unless the workflow sets `onIncompatibleResume` |
| An eval baseline | `agboss eval rescore` refuses the baseline of the other hash: record it again |
| A signed build | Refused at start with `[build.profile-differs]`: build and sign it again with this release |

The way out: let an instance of the earlier release, under the locale it had, finish or cancel these executions (a held one is lifted
there first). `app.stop` ends one without an undo.

Known limit: the order comes from the collation data (ICU) inside Node. One test holds a fixed list of names in its order; a
version of Node that sorts it differently is not supported.

## Consequences

- A prompt edit strands nobody and a graph edit never resumes silently: a guarantee with a checker (`Guarantees`).
- Every 0.1.2 execution names its build: there is no 0.1.1→0.1.2 migration and no snapshot-less paused execution.
- The store contracts gain the snapshot and build methods and the build columns of the record; the PostgreSQL, MySQL and
  MongoDB stores have them since their 0.1.4 work (#1628).
- A reordered or extended `oneOf` no longer breaks a checkpoint, at the price of a changed `answeredWith`.
