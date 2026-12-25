# Known issues of 0.1.3

This page lists the defects we know of in the released version 0.1.3 and says what to do about them.

**Status: the fixes for all of them are planned for 0.1.4, which is not released yet.** There is no separate fix release for 0.1.3.
The lines "After the upgrade" describe 0.1.4 as planned. They can still change until it is released.
0.1.1 and 0.1.2 have most of the same defects; the table names the versions. We checked them by reading the code only. 0.1.0 was not
checked.

The column "Checked on 0.1.3" says how we know that 0.1.3 has the defect. "Run": we ran the code of 0.1.3 and saw it. "Read": we
only read the code of 0.1.3. "Run in part": we saw a part of what the entry says and only read the rest.

A link in the last column goes to the public pull request with the fix, or to its issue when the pull request is not open yet. "Planned"
means that there is no public page for it yet.

| Defect | Packages and versions | Checked on 0.1.3 | Fix |
| --- | --- | --- | --- |
| **Money and lost work** | | | |
| [A child workflow that waits twice fails its run](#a-child-workflow-that-waits-twice-fails-its-run) | core 0.1.1 to 0.1.3 | Run | [#1571](https://github.com/agbossjs/agboss/issues/1571) |
| [A cancel can miss the undo of a running action](#a-cancel-can-miss-the-undo-of-a-running-action) | core 0.1.1 to 0.1.3 | Run in part | [#1850](https://github.com/agbossjs/agboss/issues/1850), [#1852](https://github.com/agbossjs/agboss/issues/1852) |
| [A failed branch leaves the work of a queued child without its undo](#a-failed-branch-leaves-the-work-of-a-queued-child-without-its-undo) | core 0.1.1 to 0.1.3 | Run | [#1850](https://github.com/agbossjs/agboss/issues/1850) |
| [An undo can be sent twice after a cancel](#an-undo-can-be-sent-twice-after-a-cancel) | core 0.1.1 to 0.1.3 | Run | [#1868](https://github.com/agbossjs/agboss/issues/1868) |
| [A refund can be paid twice when a run is cancelled during its undo](#a-refund-can-be-paid-twice-when-a-run-is-cancelled-during-its-undo) | core 0.1.3 | Run | Planned |
| [An automatic undo cannot send its call under a PII policy](#an-automatic-undo-cannot-send-its-call-under-a-pii-policy) | core 0.1.1 to 0.1.3 | Run | [#1870](https://github.com/agbossjs/agboss/pull/1870) |
| [The undo call of a child workflow is not listed with its run](#the-undo-call-of-a-child-workflow-is-not-listed-with-its-run) | core 0.1.1 to 0.1.3 | Run | [#1870](https://github.com/agbossjs/agboss/pull/1870) |
| [A failed undo of a child workflow is not reported](#a-failed-undo-of-a-child-workflow-is-not-reported) | core 0.1.1 to 0.1.3 | Run in part | [#1870](https://github.com/agbossjs/agboss/pull/1870) |
| [Pause and stop do not reach a queued child in time](#pause-and-stop-do-not-reach-a-queued-child-in-time) | core 0.1.1 to 0.1.3 | Run in part | [#1859](https://github.com/agbossjs/agboss/issues/1859), [#1861](https://github.com/agbossjs/agboss/issues/1861) |
| [An unpause ends a run that has a child or a parallel launch](#an-unpause-ends-a-run-that-has-a-child-or-a-parallel-launch) | core 0.1.1 to 0.1.3 | Run | [#1853](https://github.com/agbossjs/agboss/pull/1853) |
| [A rolling change of the idempotency secret can repeat a call](#a-rolling-change-of-the-idempotency-secret-can-repeat-a-call) | core, postgres and mongodb 0.1.1 to 0.1.3, mysql 0.1.3 | Run in part | [agbossjs/postgres#169](https://github.com/agbossjs/postgres/pull/169), [agbossjs/mysql#21](https://github.com/agbossjs/mysql/pull/21), [agbossjs/mongodb#133](https://github.com/agbossjs/mongodb/pull/133) |
| [A refused A2A call may be sent again](#a-refused-a2a-call-may-be-sent-again) | core 0.1.1 to 0.1.3 | Read | [#1843](https://github.com/agbossjs/agboss/pull/1843) |
| [An instance without the workflow ends a waiting run without its undo](#an-instance-without-the-workflow-ends-a-waiting-run-without-its-undo) | core 0.1.1 to 0.1.3 | Read | Planned |
| [A cancel of a paused run is lost when the process dies](#a-cancel-of-a-paused-run-is-lost-when-the-process-dies) | core 0.1.1 to 0.1.3 | Run | [#1845](https://github.com/agbossjs/agboss/pull/1845) |
| [A failed read of the store can block a run](#a-failed-read-of-the-store-can-block-a-run) | core 0.1.1 to 0.1.3 | Read | Planned |
| [A retry in your own model provider can end the process](#a-retry-in-your-own-model-provider-can-end-the-process) | core 0.1.1 to 0.1.3 | Run | [#1619](https://github.com/agbossjs/agboss/issues/1619) |
| [A cancel does not stop a model call that waits for its retry](#a-cancel-does-not-stop-a-model-call-that-waits-for-its-retry) | core 0.1.1 to 0.1.3 | Run | [#1880](https://github.com/agbossjs/agboss/pull/1880) |
| [A failed step does not show all it paid](#a-failed-step-does-not-show-all-it-paid) | core 0.1.1 to 0.1.3 | Read | [#899](https://github.com/agbossjs/agboss/issues/899) |
| [A cancelled run does not show all it paid](#a-cancelled-run-does-not-show-all-it-paid) | core 0.1.1 to 0.1.3 | Read | [#1872](https://github.com/agbossjs/agboss/issues/1872) |
| [Commands that only read start a full instance](#commands-that-only-read-start-a-full-instance) | cli 0.1.2, 0.1.3 | Read | [#1625](https://github.com/agbossjs/agboss/issues/1625) |
| [agboss holds ignores the thread option](#agboss-holds-ignores-the-thread-option) | cli 0.1.2, 0.1.3 | Read | [#1626](https://github.com/agbossjs/agboss/issues/1626) |
| [A GitHub comment without an id can answer an older request](#a-github-comment-without-an-id-can-answer-an-older-request) | github 0.1.3 | Run | [agbossjs/github#19](https://github.com/agbossjs/github/pull/19) |
| [A GitHub answer counts although the person took it back](#a-github-answer-counts-although-the-person-took-it-back) | github 0.1.3 | Run | [agbossjs/github#19](https://github.com/agbossjs/github/pull/19) |
| [A tree of isolated children hangs when a process dies](#a-tree-of-isolated-children-hangs-when-a-process-dies) | core 0.1.1 to 0.1.3 | Read | [#1828](https://github.com/agbossjs/agboss/pull/1828) |
| [A run three workflows deep can stay paused](#a-run-three-workflows-deep-can-stay-paused) | core 0.1.3 | Run | [#1846](https://github.com/agbossjs/agboss/pull/1846) |
| [A tool whose file is not accepted may be called again](#a-tool-whose-file-is-not-accepted-may-be-called-again) | core 0.1.1 to 0.1.3 | Read | [#1763](https://github.com/agbossjs/agboss/issues/1763) |
| [A run that waits after a failed tool call fails](#a-run-that-waits-after-a-failed-tool-call-fails) | core 0.1.1 to 0.1.3 | Run | [#1923](https://github.com/agbossjs/agboss/issues/1923) |
| [An MCP call is cancelled some time after its client left](#an-mcp-call-is-cancelled-some-time-after-its-client-left) | core 0.1.1 to 0.1.3 | Read | [#1856](https://github.com/agbossjs/agboss/issues/1856) |
| [The list of pending outbound calls can miss calls](#the-list-of-pending-outbound-calls-can-miss-calls) | postgres 0.1.1 to 0.1.3, mysql 0.1.3 | Read | [agbossjs/postgres#161](https://github.com/agbossjs/postgres/pull/161), [agbossjs/mysql#13](https://github.com/agbossjs/mysql/pull/13) |
| **Data protection** | | | |
| [Personal data inside JSON text is not always masked](#personal-data-inside-json-text-is-not-always-masked) | core 0.1.1 to 0.1.3 | Run | [#1813](https://github.com/agbossjs/agboss/pull/1813) |
| [A sensitive context value can appear in clear text](#a-sensitive-context-value-can-appear-in-clear-text) | core 0.1.1 to 0.1.3 | Read | [#1763](https://github.com/agbossjs/agboss/issues/1763) |
| [An erasure of files in S3 can report success too early](#an-erasure-of-files-in-s3-can-report-success-too-early) | core 0.1.1 to 0.1.3 | Run | [#1858](https://github.com/agbossjs/agboss/pull/1858) |
| [An erasure fails when a start never got a thread](#an-erasure-fails-when-a-start-never-got-a-thread) | core 0.1.2, 0.1.3 | Run | [#1471](https://github.com/agbossjs/agboss/issues/1471) |
| [An erasure gives up the undo of a paused run](#an-erasure-gives-up-the-undo-of-a-paused-run) | core 0.1.2, 0.1.3 | Read | [#1863](https://github.com/agbossjs/agboss/issues/1863) |
| [An erasure by owner misses some rows](#an-erasure-by-owner-misses-some-rows) | postgres 0.1.2, 0.1.3, mysql 0.1.3 | Read | [agbossjs/postgres#163](https://github.com/agbossjs/postgres/pull/163), [agbossjs/mysql#15](https://github.com/agbossjs/mysql/pull/15) |
| [An erasure of one person keeps the reference of a pause](#an-erasure-of-one-person-keeps-the-reference-of-a-pause) | core 0.1.2, 0.1.3 | Read | Planned |
| [A slow instance can write after an erasure](#a-slow-instance-can-write-after-an-erasure) | core 0.1.2, 0.1.3 | Read | [#1471](https://github.com/agbossjs/agboss/issues/1471) |
| [A duration in historyTtl is not applied](#a-duration-in-historyttl-is-not-applied) | core 0.1.1 to 0.1.3 | Read | [#1318](https://github.com/agbossjs/agboss/issues/1318) |
| [A generated API client can put a credential into an error](#a-generated-api-client-can-put-a-credential-into-an-error) | cli 0.1.3 | Read | [#1830](https://github.com/agbossjs/agboss/pull/1830) |
| **The rest** | | | |
| [A test writes to the storage of the application](#a-test-writes-to-the-storage-of-the-application) | core 0.1.1 to 0.1.3 | Read | [#1625](https://github.com/agbossjs/agboss/issues/1625) |
| [A phone mask stops the answers from chat channels](#a-phone-mask-stops-the-answers-from-chat-channels) | core, slack, telegram and github 0.1.3 | Run in part | [#1815](https://github.com/agbossjs/agboss/pull/1815) |
| [A shadow replay can report a wrong match](#a-shadow-replay-can-report-a-wrong-match) | core and cli 0.1.3 | Read | [#1826](https://github.com/agbossjs/agboss/pull/1826) |
| [The time limit of a hold does not cancel the run](#the-time-limit-of-a-hold-does-not-cancel-the-run) | core 0.1.3 | Read | [#1926](https://github.com/agbossjs/agboss/issues/1926) |
| [Suggested command lines are not quoted](#suggested-command-lines-are-not-quoted) | cli 0.1.2, 0.1.3 | Read | [#1626](https://github.com/agbossjs/agboss/issues/1626) |
| [An error whose causes form a loop hangs the process](#an-error-whose-causes-form-a-loop-hangs-the-process) | core and cli 0.1.3 | Read | [#1930](https://github.com/agbossjs/agboss/issues/1930) |

The packages are `@agboss/core`, `@agboss/cli`, `@agboss/postgres`, `@agboss/mysql`, `@agboss/mongodb`, `@agboss/github`, `@agboss/slack` and
`@agboss/telegram`.

## Money and lost work

### A child workflow that waits twice fails its run

- **What you see.** The run ends `failed` after the first answer. The text is "stopped at no finish node and waits for nothing".
- **Who is affected.** Runs with a child workflow that waits for more than one answer: an agent in a child that needs two
  approvals, two `@ExternalTask` steps in a child, or two questions open at once in one child. The same steps directly in the
  root workflow work. A child that waits once works.
- **What is lost.** The run cannot be continued. Steps with `compensateWith` are undone, other finished steps stay done. A
  new run on the same thread works, but it starts from the beginning.
- **Until 0.1.4.** Give each child at most one pause, or put the questions in the root workflow. A workflow between the root
  and the child does not help.
- **After the upgrade.** Look for failed runs with the text above. Check which of their steps were done before you start them again.

### A cancel can miss the undo of a running action

- **What you see.** The run ends `cancelled`, but one finished action is not undone, for example a payment without its refund.
- **Who is affected.** Runs that are cancelled or paused while an action with `compensateWith` is at work and still completes. Three cases:
  - The action is in a child workflow on another instance or process (`AnyWorker`, `OtherWorker`, `IsolatedWorker`). Nothing is logged.
  - The action is in the process that cancels, and it goes on for longer than `compensationTimeout` (15 seconds by default) after the cancel. The log
    says `compensation.step-still-running`. The process undoes the action when it returns, but if the process ends before that, the undo is lost.
  - The run is paused with `app.pause` in the `Immediate` mode while the action is at work, and is cancelled later. The action can stay without
    its undo, with or without a child workflow. After a restart between the pause and the cancel it always does.
- **Until 0.1.4.** Keep children with such actions on `CurrentProcess`, the default. Let the actions stop when
  `ExecutionContext.signal` aborts. Pause with `AfterStep`, the default, and not with `Immediate`: the action then finishes and its undo is
  kept. After you cancel a run at such a moment, check the outside system and undo by hand what is left.
- **After the upgrade.** Check the runs that were cancelled at such a moment. The upgrade does not undo their actions.

### A failed branch leaves the work of a queued child without its undo

- **What you see.** One branch of a parallel launch fails, and the run goes on with its `.onError`. A child workflow in another branch was making a payment at that
  moment. The payment succeeds and is never undone, and nothing is logged.
- **Who is affected.** Parallel launches with a child on `AnyWorker` that has steps with `compensateWith`, also with only one instance. From the code,
  the same holds for `OtherWorker` and `IsolatedWorker`, for a child that still works when a quorum is reached, and for steps that
  such a child had already finished. A step directly in the parallel launch, or a child in its parent's process, is undone as long as
  the process lives.
- **Until 0.1.4.** Let such children run in the parent's process: leave out `placement`, and check that `defaults.workflows.placement` of the application does not
  set another one. The child then no longer runs on other instances.
- **After the upgrade.** Check the runs in which a branch failed beside such a child, and undo by hand what is left. The upgrade does not undo it.

### An undo can be sent twice after a cancel

- **What you see.** A step is undone twice, for example a refund is sent twice. The run ends `cancelled`, and nothing tells of the second call.
- **Who is affected.** Runs with a child workflow on `AnyWorker` that has a child of its own, when three things come together: a step of the inner child is
  being undone, the instance that does it stops during the undo or right after it, and the run is cancelled before another instance takes the
  child over. If another instance takes the child over first, the undo is sent once. The steps of the child on `AnyWorker` itself are not
  affected. We ran this with `Idempotency.sendOnce`. From the code, `Idempotency.runOnce` in an undo step has the same defect, unless it has a
  business key (`key`).
- **Until 0.1.4.** Send the `idempotencyKey` of the call to the outside system, and let that system refuse a repeat: both calls have the same
  key. If it cannot do this, let the undo step ask it by this key before it sends.
- **After the upgrade.** Check the runs that were cancelled soon after an instance stopped.

### An automatic undo cannot send its call under a PII policy

- **What you see.** A run fails or is cancelled, and its undo step does not reach the outside system, for example a refund is not sent. The error is
  `execution.compensation-failed`, caused by `outbound-call.unmasked`. If the undo belongs to a child workflow and the run was cancelled,
  there is no error at all: the call returns `cancelled`.
- **Who is affected.** Applications with a PII policy on any workflow, when an action's `compensateWith` step sends through
  `Idempotency.sendOnce`. The undo after a failed join works, and so does an undo that uses `Idempotency.runOnce`.
- **Until 0.1.4.** After a run failed or was cancelled, read its calls with `app.outboundCallsOf`. The undo of a call has the same `idempotencyKey` with
  `:compensation` at the end. A `completed` call without such a partner may still need its undo: check it in the outside system,
  and make the missing call by hand. For runs with child workflows, do this also when the run ended `cancelled` without an error.
  The undo of a child workflow can be missing in this list although it was sent. Read
  [how to find it](#the-undo-call-of-a-child-workflow-is-not-listed-with-its-run) first, or you may refund twice.
  The list also shows calls that need no undo or were undone in another way, for example with `runOnce`. It does not show calls
  whose `ttl` has passed. Calls with a business key of your own have to be compared by hand. Do not remove the PII policies.
- **After the upgrade.** Check the earlier failed and cancelled runs in the same way. The upgrade does not send the missing calls.

### The undo call of a child workflow is not listed with its run

- **What you see.** Two effects:
  - `app.outboundCallsOf` for the run shows a payment made in a child workflow, but not its refund. The refund was sent. If you trust the list, you
    may refund twice.
  - `app.eraseData` with `abandonUndo` runs while such an undo is at work. The refund is still sent, and its stored request stays after the erasure.
    An ordinary erasure by thread or owner after the end of the run removes it.
- **Who is affected.** Undo steps (`compensateWith`) that send through `Idempotency.sendOnce`, in one of two cases:
  - The child runs on `AnyWorker`, and the run was cancelled.
  - The child had finished before its parent failed, on any placement. This also holds when the parent handles the failure, or when the child was a
    branch of a join.
- **Until 0.1.4.** Call `app.outboundCallsOf` once more with the child's execution id as `rootExecutionId`. The payment's record has this id as
  `executionId`. In such an undo step, do not use `executionContext.root`: it names the wrong execution. After an erasure with `abandonUndo`, run
  the erasure once more.
- **After the upgrade.** Records from before the upgrade stay under the child's id. If you erased data with `abandonUndo` and did not repeat the erasure, run
  it once more.

### A failed undo of a child workflow is not reported

- **What you see.** A step of a child workflow was not undone, for example a refund got no answer, and nobody is told. Two cases:
  - The run was cancelled. The call returns `cancelled` without an error. We ran this case on 0.1.3.
  - A branch of a parallel launch failed, or a quorum was reached, while the child worked beside it. The run goes on with its `.onError` or past the
    quorum. We saw this case on a later version and only read the code of 0.1.3.
- **Who is affected.** In the first case, runs whose child works in its parent's process (the default). In the second case, parallel
  launches with a child workflow as a branch.
- **Until 0.1.4.** After a cancel or a failed branch of a workflow with children, look at `app.pendingOutboundCallsOf`. It shows a refund that got no answer,
  but not one that failed before it was sent. For payments, compare with the outside system.
- **After the upgrade.** The run will end with `execution.compensation-failed` in these cases. Handle this error where you now treat `cancelled` as
  "everything is undone". Check earlier runs by hand.

### Pause and stop do not reach a queued child in time

- **What you see.** Two effects:
  - After `app.pause` or `app.stop`, a child workflow that waits in the queue still starts, and one that is at work can start further steps. It can
    make a payment while its run is paused or stopped. After a pause in the `Immediate` mode, a step can start again and again.
  - `app.stop` promises that nothing is undone. With such a child it can run undo steps, so a payment is refunded that nobody asked to
    refund. The run can also end `failed` instead of `stopped`.
- **Who is affected.** Runs with a child workflow on `AnyWorker`, `OtherWorker` or `IsolatedWorker`. The unwanted undo
  after a stop was shown on a later version; the code in question is the same in 0.1.1 to 0.1.3.
- **Until 0.1.4.** When the work must end, use `app.cancel`. **A cancel runs
  the undo steps**, so use it only if refunds are acceptable. A child, at work or claimed after the cancel, can take up to 10 seconds to see the cancel, and
  steps can start in this time. A call through `Idempotency` is then refused, a plain outside call is not. So make outside calls through `Idempotency`. See also
  [the undo that a cancel can miss](#a-cancel-can-miss-the-undo-of-a-running-action).
- **After the upgrade.** Check the runs that you stopped or paused while such a child was queued or at work.

### An unpause ends a run that has a child or a parallel launch

- **What you see.** `app.pause` stops a run while a child workflow is at work. `app.unpause` then ends the run `cancelled` and
  runs its undo steps, instead of going on. With a parallel launch and the `AfterStep` mode, the run ends `failed`.
- **Who is affected.** Runs paused by an operator while a child works in its parent's process (the default), or while the
  branches of a parallel launch work. Waiting for a person's answer is another mechanism and is not affected.
- **Until 0.1.4.** Do not call `app.pause` on workflows with such children or parallel launches. There is no way to continue a
  run that was already paused there: an unpause ends it.
- **After the upgrade.** Nothing to do for new pauses.

### A refund can be paid twice when a run is cancelled during its undo

- **What you see.** One undo action runs twice in the same run, for example a refund is paid twice. The run ends `cancelled`.
- **Who is affected.** Runs whose undo action (`compensateWith`) moves money or does something else that must not be repeated, when the run is
  cancelled while an undo is already at work. The defect does not need a child workflow or a second instance. No value of
  `compensationTimeout` avoids it.
- **Until 0.1.4.** Give every undo action that must happen once a business key: call `Idempotency.sendOnce` or `Idempotency.runOnce` in it with a
  `key` made from the payment it undoes, for example the payment's id. Let the outside system refuse a repeat of the same refund too, if it can.
  From the code, both runs of the undo then have the same key; we did not test this. Do not cancel a run while its undo is at work.
- **After the upgrade.** Look in the outside system for repeated refunds of runs that were cancelled soon after a step had failed.

### A rolling change of the idempotency secret can repeat a call

- **What you see.** While instances write with different `idempotencySecret`s, a payment can be sent twice, or an effect of
  `Idempotency.runOnce` can be done twice. The two calls have different keys, so the outside system does not see the repeat. On PostgreSQL,
  MySQL and MongoDB a call that was still pending when the secret changed can also not be finished or tried again.
- **Who is affected.** Applications that use a business key (`key`) with `Idempotency.sendOnce` or `Idempotency.runOnce`, and change
  `idempotencySecret` while instances are running. An ordinary rolling deployment does this. We ran it with 0.1.3 and two instances on one SQLite
  file, where one instance knew only the old secret. A rollout in two steps, where each instance knows both secrets, does not help: two
  instances can still send the same call at the same moment. We saw this on PostgreSQL with the code of 0.1.4 before its fix, and read the same
  fault in the released packages for PostgreSQL, MySQL and MongoDB.
- **Until 0.1.4.** The best is not to change the secret. If you have to, do not let instances with different secrets run at the same time. We did not
  test these steps:
  1. Look at `app.pendingOutboundCallsOf` and let the calls that are still pending finish. The list
     [can miss calls](#the-list-of-pending-outbound-calls-can-miss-calls).
  2. Stop all instances.
  3. Set the new secret as `idempotencySecret` and the old one as `previousIdempotencySecret`. Without the old one a call can be sent twice.
  4. Start the instances again. Keep the previous secret until nothing stored under it is left, pending calls included. A row
     whose secret is gone is not found, and its call is sent again.
- **After the upgrade.** Change the secret only when every instance runs 0.1.4, and in two steps: first all instances know both
  secrets, then they write with the new one. Changing it in one step will still not be safe. If you changed the secret in a rolling
  deployment, look for repeated calls from that time in the outside system.

### A refused A2A call may be sent again

- **What you see.** An agent called through `@A2AAgent` answers with an HTTP status of 400 to 499 (other than 408 and 429).
  AGBoss records the call as "nothing was done". If the step runs again, the message is sent again. If the agent had done the
  work before it refused, the work is done twice.
- **Who is affected.** Calls to agents that can act and then answer with such a status, and that do not recognise a repeated
  `messageId`. The second message has the same `messageId`, so an agent that checks it does the work once.
- **Until 0.1.4.** Make sure the called agent treats a repeated `messageId` as the same request. If it cannot, do not repeat the
  step automatically, and check with the agent after such an error.
- **After the upgrade.** Such a call will stay pending and be listed by `app.pendingOutboundCallsOf`. It will not be sent again to a foreign agent.

### An instance without the workflow ends a waiting run without its undo

- **What you see.** An erasure (`app.eraseData`) or an A2A `CancelTask` ends a run that waits for a person's answer, and reports it as done. The undo
  steps of the run did not start. For example, a payment stays without its refund.
- **Who is affected.** Deployments whose instances do not all have the same workflows, when the instance that runs the erasure or the cancel does not have the
  workflow of the waiting run. 0.1.1 has no `app.eraseData`; there it is only the A2A `CancelTask`.
- **Until 0.1.4.** Run erasures and A2A cancels on an instance that has every workflow with open runs.
- **After the upgrade.** Check the runs that such an instance ended, and undo by hand what is left. The upgrade does not undo it.

### A cancel of a paused run is lost when the process dies

- **What you see.** An operator pauses a run with `app.pause` and then cancels it. If the process dies during the cancel, the
  run stays `paused`, and its undo steps (a refund, a released reservation) do not run. The same happens with `app.stop`,
  which has no undo.
- **Who is affected.** Only runs paused with `app.pause`. A run that waits for a person's answer is cancelled correctly.
- **Until 0.1.4.** Call `app.cancel` again for the thread. The second call ends the run and runs its undo.
- **After the upgrade.** The recovery sweep will end such runs by itself, also those left by 0.1.3.

### A failed read of the store can block a run

- **What you see.** A run stays `running` and does nothing. No other instance takes it over. `app.cancel` answers `true`, but the run does not end.
- **Who is affected.** Runs that an instance takes over from another one, when one read of the store fails at that very moment. This was
  shown for the recovery after a crash. From the code, `app.resume` has the same defect.
- **Until 0.1.4.** Restart the instance that holds the run. Its lease then runs out, and another instance takes the run over. If you do not know which
  instance it is, restart them one after the other.
- **After the upgrade.** Nothing to do.

### A retry in your own model provider can end the process

- **What you see.** The Node process ends with an unhandled rejection that comes from your model provider. All runs of that process stop, and other
  instances or the next start have to take them over.
- **Who is affected.** Applications with a `@ModelProvider` class that has its own `complete()` or `stream()` and a `retryPolicy`. A
  model call has to fail and wait for its retry, and its caller has to leave during that wait, for example because the run was
  cancelled. The retry still starts, and when it fails, nobody handles the error. A timeout of a call that is already at work
  is handled and does not cause this. Providers without a `retryPolicy` are not affected.
- **Until 0.1.4.** In `complete()`, look at `request.signal.aborted` first. If it is `true`, return an empty answer instead of an error: AGBoss does not
  read it and ends the call with the caller's reason. If the provider has a `stream()`, remove its `retryPolicy`.
- **After the upgrade.** Remove the check if you added it, and set the `retryPolicy` again.

### A cancel does not stop a model call that waits for its retry

- **What you see.** Two effects:
  - A run is cancelled while a failed model call waits for its retry. The cancel takes effect only after the whole wait, and one more request goes to the
    provider first. That request can cost money.
  - If the provider has a `fallback`, the call can then go on to the fallback model, which costs money too. We saw this only for model calls that carry no
    cancel signal of their own. The model calls of an agent carry one. We did not check which other calls of an application do.
- **Who is affected.** Applications with a `retryPolicy` on a `@ModelProvider`. We saw it with the OpenAI-compatible, OpenRouter, Anthropic and Gemini
  drivers, and did not run the others.
- **Until 0.1.4.** Set a `rateLimitPolicy` on the provider: the further request is then not sent. The cancel still waits, so keep the waits of the
  `retryPolicy` short, for example with a small `maxDelay`. With the OpenAI-compatible and OpenRouter drivers a `rateLimitPolicy` does
  not stop the fallback.
- **After the upgrade.** Nothing to do.

### A failed step does not show all it paid

- **What you see.** An agent's step fails after it has called its model or its tools: a file of a tool's result is over a limit or cannot be
  read, an output guardrail blocks the answer, or an error of your own code ends the step. What the step had paid by then is missing from its record,
  from the record of its child workflow, from `result.spend` and from the cost of the turn. Budgets and the cost ledger have it.
- **Who is affected.** Everybody who reads the cost of steps or runs that failed, also when `.onError` took the failure.
- **Until 0.1.4.** Take the cost of a failed step from the cost ledger or from the provider's bill.
- **After the upgrade.** The records of runs that failed earlier stay as they are.

### A cancelled run does not show all it paid

- **What you see.** A run is cancelled while a step works. What this step has paid by then is missing from the run's history, from the
  cost of its turn and from the cancelled output. Budgets and the cost ledger have it, with one exception: a model call of a
  quorum's arbiter that the cancel interrupts is in neither.
- **Who is affected.** Everybody who reads the cost of cancelled runs. The exception concerns only a quorum whose arbiter asks a model.
- **Until 0.1.4.** Take the cost of a cancelled run from the cost ledger or from the provider's bill. Leave some room in a budget
  where a quorum's arbiter asks a model.
- **After the upgrade.** The records of runs that were cancelled earlier stay as they are.

### Commands that only read start a full instance

- **What you see.** `agboss holds list`, `agboss erase status` and the `--dry-run` of the `holds` and `erase` commands start the
  application as a normal instance. While the command runs, this instance also does an instance's usual work: it can continue runs whose
  instance died, take queued child workflows, go on with open erasures and delete expired records. Agents and actions can run and spend money.
- **Who is affected.** Everybody who runs these commands against a store with real data, for example from a laptop with other
  code or other credentials than the deployed application.
- **Until 0.1.4.** Run these commands only where the application itself may run: the same version, the same environment, the same credentials.
- **After the upgrade.** Such a command no longer does an instance's work. It still opens the database as the application does, so it can create a missing
  SQLite file, or migrate an older one, which 0.1.3 then refuses to open. Only the commands of `agboss mcp-cli --read-only` will not do this
  ([#1849](https://github.com/agbossjs/agboss/issues/1849)).

### agboss holds ignores the thread option

- **What you see.** `agboss holds list`, `lift` and `cancel` accept `--thread <id>` and ignore it. The command works on every
  held execution of the tenant that matches the other options, up to `--limit` (100 by default). `cancel` ends them and runs their undo.
- **Who is affected.** Everybody who uses `--thread` with these commands. `app.listHeld`, `app.liftHold` and `app.cancelHeld`
  with `threadId` work correctly.
- **Until 0.1.4.** Use `--execution <id>`, and look at the result of `--dry-run` first. See the section above on where to run it.
- **After the upgrade.** If you used `--thread` with `lift` or `cancel`, check which executions it changed.

### A GitHub comment without an id can answer an older request

- **What you see.** Two requests for approval are open on one issue or pull request. A comment without an id is meant for the
  newer one. If the newer one has just been closed or has expired, the comment answers the older one.
- **Who is affected.** Users of the webhook of `@agboss/github` with more than one open request on a thread. With one request per thread
  there is nothing older to answer.
- **Until 0.1.4.** Always answer with the id that the card shows: `/approve <id>` or `/reject <id>`. Do not use free-text replies on
  threads with several requests.
- **After the upgrade.** Check the approvals of threads that had several open requests.

### A GitHub answer counts although the person took it back

- **What you see.** A request is approved, although the comment says more than that or no longer exists. Two cases:
  - Only the first line of a comment with a command is read. Text below `/approve`, such as an objection, is ignored.
  - The webhook failed with status 500 and somebody presses "Redeliver" on GitHub. The old text of the comment is used, even if the comment was edited or
    deleted since then.
- **Who is affected.** Users of `@agboss/github`. The first case is in the webhook and in polling, the second only in the webhook. `@agboss/slack`
  and `@agboss/telegram` read the whole message.
- **Until 0.1.4.** Write nothing but the command and its reason, on one line. Do not answer by e-mail, because the mail adds the old text below.
  Before you redeliver a failed delivery, check that the comment still stands.
- **After the upgrade.** Look through the approvals that were given with a longer comment.

### A tree of isolated children hangs when a process dies

- **What you see.** The run stays `running` and does not go on.
- **Who is affected.** Runs with `ChildPlacement.IsolatedWorker` children at two or more levels, when the process of a child
  below the first level dies. A dead process of a first-level child is replaced as documented.
- **Until 0.1.4.** Use isolated children at one level only.
- **After the upgrade.** Nothing to do. A process that waits for a child will notice that the child's process is gone.

### A run three workflows deep can stay paused

- **What you see.** The run stays `paused`, but no question is open, so nobody can answer it.
- **Who is affected.** Runs where a child of a child waits for an answer, when the instance stops just after it took the
  answer. The child in the middle runs in the process of the root workflow (the default). The innermost child can run anywhere.
- **Until 0.1.4.** Put the question in the root workflow or in its direct child. A run in this state can be ended with `app.cancel`.
- **After the upgrade.** Nothing to do for new runs.

### A tool whose file is not accepted may be called again

- **What you see.** A tool that returns a file over the inline cap (64 KB a file, 256 KB together) with no file store listed, or an
  inline file over that cap whose digest or size is wrong, has run, but its model reads a tool error and may call it again.
- **Until 0.1.4.** List a file store, return the right digest and size, and make a tool's effect through `Idempotency`.

### A run that waits after a failed tool call fails

- **What you see.** `app.execute` throws `StoreError.UnreadableRecord` ("a stored paused run is not readable") when the run has to
  wait for an answer. The question is not listed by `app.listPauses`, so nobody can answer it. The history has the same defect:
  `ExecutionHistoryRepository` throws the same error for a run with such a tool call, also when the run finished.
- **Who is affected.** Applications that keep their data in a database. We ran it with SQLite; from the code, the other stores have the
  same defect. The run fails when an agent has finished, one of its tool calls had failed, and a later step waits. The history cannot
  be read after a tool call that failed or was declined, if the application keeps it (`retention.executionRecords`).
- **Until 0.1.4.** Let a tool catch its own failure and return it as an ordinary output. There is no way around it for a declined call.
- **After the upgrade.** The history that 0.1.3 stored can be read. Start the runs that failed in this way again, and check first which
  of their steps were done.

### An MCP call is cancelled some time after its client left

- **What you see.** A run that an MCP client started ends `cancelled`, although nobody cancelled it.
- **Who is affected.** Applications that serve an `@McpEndpoint` with `mcpHttpListener`. The client's connection has to close while the run is
  at work, and the run has to go on for longer than `sessionIdleTimeout` (30 minutes by default) after that.
- **Until 0.1.4.** Set `sessionIdleTimeout` above the duration of your longest run.
- **After the upgrade.** Nothing to do.

### The list of pending outbound calls can miss calls

- **What you see.** `app.pendingOutboundCallsOf` returns the calls in a wrong order as soon as their row numbers have a
  different number of digits. When the list has more than one page, some calls can be on no page.
- **Who is affected.** Applications on PostgreSQL or MySQL that read this list page by page. The default page has 100 calls.
  Only the list is wrong: no call is lost, sent again or delayed. SQLite, MongoDB and the in-memory store are not affected.
- **Until 0.1.4.** Ask for all calls in one page, with a `limit` above the number of pending calls (for example 1000).
- **After the upgrade.** Read the list once more if you used it to settle payments.

## Data protection

### Personal data inside JSON text is not always masked

- **What you see.** A PII policy does not find some values when they stand in JSON text, for example in a field that holds
  several lines. The value reaches the model, a trace or a log line in clear, or only a part of it is masked. A `block` rule does not refuse the call.
- **Who is affected.** Applications that rely on the built-in formats of PII policies, such as card numbers, account numbers, phone
  numbers and passwords, for text inside objects. A tool result that is an object is the usual case.
- **Until 0.1.4.** Return long texts from a tool as a plain string, not as a field of an object. Remove personal data in the
  tool itself where it must not reach the model.
- **After the upgrade.** Stored traces and logs are not masked again. Check them, and delete them where needed.

### A sensitive context value can appear in clear text

- **What you see.** A value that a tenant or execution context field marks `sensitive` can appear in clear text when a tool returns it,
  in its answer or in a file's name: in traces, observers' events, the execution record and its history; in the model's request when
  a PII policy is declared; and in the checkpoint when no `piiSecret` is set.
- **Until 0.1.4.** Do not let a tool return such a value: leave it out of the tool's output DTO and of file names, or replace it in the
  tool.
- **After the upgrade.** 0.1.4 hides it.

### An erasure of files in S3 can report success too early

- **What you see.** `app.eraseData` or a retention sweep reports that files are gone, but bytes are still in the bucket.
- **Who is affected.** Applications with `S3Driver`. Three cases are known: the bucket keeps versions, so a delete only hides the
  file; a process died while it saved a file; the storage answered a listing incompletely.
- **Until 0.1.4.** After an erasure, look into the bucket under your `prefix`, also at old versions. Delete what is left
  there. For a bucket with versions, add a lifecycle rule that removes old versions.
- **After the upgrade.** Check the bucket once for erasures made by earlier versions. In a bucket with versions an erasure
  will fail with an error instead of a success; the versions are still yours to remove.

### An erasure fails when a start never got a thread

- **What you see.** `app.eraseData` and `agboss erase` for an owner or a tenant fail with `ExecutionError.InvalidThreadId`. They
  fail again at each try, and the data stays. New runs of this owner are refused from then on, because the erasure is still open.
- **Who is affected.** Owners and tenants with a start that was refused by a budget, or whose process died at the very
  beginning. Such a start has an execution id but no thread.
- **Until 0.1.4.** Erase the owner's threads one by one, with `threadId` (`agboss erase thread`). This also works after the erasure by owner has failed, but
  it does not lift the refusal of new runs.
- **After the upgrade.** The recovery sweep will finish erasures that are still open. Check them with `app.erasureStatus`.

### An erasure gives up the undo of a paused run

- **What you see.** `app.eraseData` with `abandonUndo: true` erases a run that an operator had paused, and its undo steps never start. For example, a
  payment stays without its refund. The report lists the run under `unfinishedUndo`. Without `abandonUndo` nothing is
  erased: the call ends `blocked-by-undo`, also when you try again.
- **Who is affected.** Erasures that reach a run paused with `app.pause`. Runs that wait for a person's answer are ended with
  their undo, except [on an instance without their workflow](#an-instance-without-the-workflow-ends-a-waiting-run-without-its-undo).
- **Until 0.1.4.** Before the erasure, end such runs with `app.cancel` for their threads. This runs their undo. Then erase. Use `abandonUndo` only
  for a run whose undo was started and does not finish.
- **After the upgrade.** Look at `unfinishedUndo` in the reports of earlier erasures with `abandonUndo`, and check these runs in the outside system. The
  upgrade cannot undo them: their data is gone.

### An erasure by owner misses some rows

- **What you see.** The erasure succeeds, but some rows in the owner's threads stay.
- **Who is affected.** Applications on `@agboss/postgres` or `@agboss/mysql`. The rows are A2A tasks and messages, results of
  idempotent effects and outbound calls that were stored without an owner. SQLite is not affected.
- **Until 0.1.4.** Erase the owner, and then each thread of the owner with `threadId`. An erasure of a thread or of a whole
  tenant takes these rows.
- **After the upgrade.** Repeat the erasure for owners that you erased with an earlier version.

### An erasure of one person keeps the reference of a pause

- **What you see.** `app.eraseData` with `actorId` (`agboss erase actor`) reports success and replaces the person's id. The
  `externalRef` of the pauses this person answered or was assigned to stays, also in the history. In a private Telegram chat it
  holds the chat number, and that is the person's own number.
- **Who is affected.** Erasures by `actorId` when a channel puts something about a person into the reference. An erasure by thread,
  owner or tenant deletes the pauses with their references.
- **Until 0.1.4.** Also erase the threads or the owners of these pauses. This deletes all data of the thread or the owner, not only
  the person's part.
- **After the upgrade.** References that an earlier erasure left are still there. Erase their threads or owners.

### On SQLite, bytes of erased data can stay in the file

- **What you see.** `app.eraseData` reports success and no query finds the data. A search through the bytes of the database file
  sometimes still finds a piece of it.
- **Who is affected.** Applications on SQLite that erase data, by tenant, owner, thread or actor. Other databases are not affected by this.
- **Until 0.1.4.** After an erasure, run `VACUUM` and then `PRAGMA wal_checkpoint(TRUNCATE)` on the file while no instance runs.
- **After the upgrade.** The first retention sweep rewrites a file of up to 256 MB. Rewrite a larger one yourself, with the same two commands.

### A slow instance can write after an erasure

- **What you see.** After a finished erasure, a record or a thread of the erased owner is there again.
- **Who is affected.** Applications with several instances, or with slow starts, when an instance stands still during the erasure and goes on after it.
  Most writes of an erased run are refused. The start of a run and its record are not.
- **Until 0.1.4.** Repeat the erasure when the instances that ran at that time are done or restarted.
- **After the upgrade.** Repeat the erasure for owners where you are not sure.

### A duration in historyTtl is not applied

- **What you see.** `@Workflow({ historyTtl: days(7) })` is accepted, but the history is kept for the whole
  `retention.executionRecords` of the application. The history holds inputs and outputs.
- **Who is affected.** Applications that set `retention.executionRecords` and a shorter duration in `historyTtl`. `Ttl.None` works.
  Without `retention.executionRecords` no history is kept.
- **Until 0.1.4.** Set `retention.executionRecords` to the shortest duration you need, or use `Ttl.None` for the workflow.
- **After the upgrade.** The first sweep will delete history that is older than its `historyTtl`, also history written by 0.1.3. To
  keep it longer, raise `historyTtl` before you upgrade.

### A generated API client can put a credential into an error

- **What you see.** A client written by `agboss generate openapi` puts the beginning of an error answer into its error. If the API
  repeats the request in that answer, the error can hold the API key, token or password. The error goes to the log and to the model.
- **Who is affected.** Projects with a generated client that sends a credential, for APIs that repeat the request in an error answer. Clients made by
  0.1.1 and 0.1.2 send no credential of their own, but have the same error text if you added one.
- **Until 0.1.4.** In the generated service, remove the answer's text from the `throw new Error(…)` in `request`. Keep the
  method, the path and the status.
- **After the upgrade.** Generate the clients again. An upgrade alone does not change them. Replace a key that may have reached a log.

## The rest

### A test writes to the storage of the application

- **What you see.** `testWith(App)` uses the storage that `@Application` lists. If that storage points to a real database, the
  test writes rows there. Only HTTP is blocked in a test, a database connection is not.
- **Who is affected.** Projects whose tests run with the environment of a shared or real database, and whose `test` profile names no
  storage of its own.
- **Until 0.1.4.** Give the `test` profile a storage of its own, for example SQLite in a temporary file, and keep the address of real databases out of the
  environment of the tests.
- **After the upgrade.** `testWith` will use storage in memory. Tests of the database itself will have to ask for the listed one.

### A phone mask stops the answers from chat channels

- **What you see.** A person presses Approve or Reject, or writes a command, and is refused. The run keeps waiting. No wrong answer is recorded.
- **Who is affected.** Applications whose PII policies mask phone numbers (`PiiKind.Phone`, `PiiGroup.Contact`) and that ask
  through `@agboss/slack`, `@agboss/telegram` or `@agboss/github`. The mask takes the number of the message for a phone number.
- **Until 0.1.4.** Leave the phone rule out of the policies of the workflow that asks, if your data allows it. Else answer from your own code
  with `app.resume` and the `pauseId`.
- **After the upgrade.** Upgrade the core and the channel packages together. Runs that still wait can then be answered.

### A shadow replay can report a wrong match

- **What you see.** `agboss eval shadow-replay` reports `matched`, although the candidate searches differently from production.
- **Who is affected.** Comparisons where the candidate changes how many passages a `@Rag` returns, its filter or its scope. The replay
  gives it the passages that production found. No data of another tenant is shown.
- **Until 0.1.4.** Do not use the shadow replay to judge such a change. Compare the profiles with `agboss eval matrix`.
- **After the upgrade.** Records kept by 0.1.3 do not say how a search was made. Their replays will be reported as `diverged-boundary`.

### The time limit of a hold does not cancel the run

- **What you see.** A hold policy sets a `ttl`, but a run that is held for longer is not cancelled. It stays held, and the log says
  `hold.ttl-failed` with `execution.thread-owner-mismatch`. Nothing is cancelled by mistake.
- **Who is affected.** Applications that set `ttl` in a `holdPolicy`. Lifts and notices of the policy are not affected.
- **Until 0.1.4.** Look for held runs with `app.listHeld`, and cancel them yourself with `app.cancelHeld`. If the thread has an owner, pass that
  owner's id as `ownerId`.
- **After the upgrade.** The `ttl` will work. Runs that are held for longer than it are then cancelled, and their undo runs. Before you upgrade,
  look at the held runs and check that you want this.

### Suggested command lines are not quoted

- **What you see.** Some commands, such as `agboss holds` and `agboss erase`, print the next command to run. A value with a space or another special
  character is not quoted in it, so the shell can read the line differently.
- **Who is affected.** People and scripts that run a suggested line as it is.
- **Until 0.1.4.** Read the line before you run it, and put quotes around ids and names. Do not let a script run it.
- **After the upgrade.** Nothing to do.

### An error whose causes form a loop hangs the process

- **What you see.** When an action, tool, guardrail, hook or undo throws an error whose `cause` chain leads back to itself, the instance hangs: it follows the causes without end, blocks the event loop, and every execution in that process stands still.
- **Who is affected.** Applications whose own code or a library builds an error with a cycle of causes, or a client generated by `agboss generate openapi` that hits such an error.
- **Until 0.1.4.** Do not set the `cause` of an error to an error that already contains it.
- **After the upgrade.** Nothing to do. Such errors end the execution as failed like any other error, and generated clients should be generated again if they can see such errors.
