# Code routers, parallel launches, quorum and workflows as steps

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

A rule needs no model: `@Router({ decidedBy: DecidedBy.Code, routes: [A, B] })`
on a class that `implements RouterHandler<Self>` decides in `route(input)`, returning one of its
targets (`Route<Self>`) — no model call, cost 0, the same flow. A router in a launch is a branch,
`toRouter(R).chooseMany([…])` (#1279), and `.onError(E, skip())` on a branch lets a failed one drop out
([Wiki → Routers](https://github.com/agbossjs/agboss/wiki/Routers)).

Several steps at once are a **parallel launch** (#273): `.inParallel([toAgent(ResearcherAgent), toAgent(CriticAgent), toAgent(CriticAgent)], { maxConcurrency: 3 })` or `.inParallel([toAction(…)])`, always followed by
`.join()`, whose values — one per class the branches give — are derived from them; one agent right
after a step whose output is `listOf(CompanyDto)` runs once
per item (`{ maxItems }` required; a longer list is truncated, never an error — `result.launches`
says `{ items, taken }`). At most `maxConcurrency` branches run at once, a new one starting as
another ends; a failed branch cancels the others and the join takes `.onError(E, …)`
([Wiki → Workflow](https://github.com/agbossjs/agboss/wiki/Workflow)).

Not every answer is always needed: a **quorum** (#279) counts them — `.joinQuorum({ min: 2, max: 3,
deadline: seconds(30) })` goes on with the counted answers, `.joinQuorumGroups({ deadline }).onGroup([LegalAgent,
CriticAgent], { priority: 1 }, toAgent(…)…)` with the first complete group (by priority),
each group on its own path. `@Arbiter` classes decide which answers count, attached with
`.arbitratedBy(X)` before the quorum (one arbiter per launch): by model, a criterion per target; by code, `@Arbitrate(A, B)` methods (with `ArbiterChatModel` injected, code that asks its own model only where it must). A single
answer a quorum may leave out is `optional(XDto)` — a step that requires it fails `agboss check` with
`[input.missing-on-path]`. At run time the quorum is decided as answers arrive: once `max` answers are
counted (or a group has won, or the quorum can no longer be reached) the other branches are
cancelled; the deadline runs on the application's `Clock`; not reached → `StepError.QuorumNotReached`
into `.onError(…)`; a failing arbiter is `StepError.Arbiter`, one past its
`timeout` is `StepError.CodeTimeout`; both fail the launch. `result.launches` and `onQuorumDecided`
show each answer as counted, rejected (and by which arbiter), surplus or cancelled, and the winning
group; `agboss generate arbiter` writes a code arbiter for a launch
([Wiki → Parallel](https://github.com/agbossjs/agboss/wiki/Parallel)).

When a join drops a branch (a sibling failed, a quorum or race was decided, or the join's deadline
passed), that branch's `executionContext.onInterrupted` cleanups run awaited in LIFO order with
`InterruptReason.Dropped`, bounded by `executionLimits.shutdownTimeout`, before `JoinFailed` undos
or `.onError` start (failing join) and before the next step or `app.execute()` resolution (succeeded
quorum or race). Execution-level reasons (`Paused`, `Stopped`, `Cancelled`, `HandedOver`) and the
step's own `TimedOut` take precedence if both occur concurrently, errors are isolated to
`onInterruptCleanupError`, and branches with no cleanups incur no wait.

A whole **workflow is a step** too (#263): `.toWorkflow(CompanyCheckWorkflow)` runs an ordinary
`@Workflow` of the application as a child — a component "start input → one of its finishes'
outputs", runnable and testable on its own. Its start is chosen by the class of what comes in (one
start, else the one taking the chain's current value; `[graph.no-matching-start]` /
`[graph.ambiguous-start]` otherwise), its scope starts with that input only, and its result is
branched by class — `.toOneOf([…])` over its `oneOf(CompanyScoreDto, CompanyRejectedDto)`, one
case per finish output class. `.forEachItem(toWorkflow(CompanyCheckWorkflow), { takeFirst: 50, maxConcurrency: 3 })` runs one child per item, joined into `listOf(…)`; a child
reached from two places has its own path `onWorkflow(W).onError(…).toOneOf([…])`.
At run time each child is an execution of its own — its id, steps and `maxSteps`, no history —
inside its parent's checkpoint and budgets; an uncaught failure of its own fails the parent's step
with `StepError.Child`, and `result.children` holds the nested records
([Wiki → Workflow-as-a-step](https://github.com/agbossjs/agboss/wiki/Workflow-as-a-step)).

A workflow may **launch itself** (#264, #1287): a thunk of its own class stands for it in
`.toWorkflow(() => Self)`, `route(() => Self)` or `.forEachItem(toWorkflow(() => Self), { takeFirst: maxItems })` — a topic too broad for one report researched subtopic by subtopic by the same workflow. A
recursive workflow sets `@Workflow({ executionLimits: { maxDepth: 3 } })` (`[graph.recursion-without-depth]`); the root is
at depth 1 (`executionContext.depth`, and each child record's `depth`), so the last level is
`depth === maxDepth`. There the framework stops it, never the prompt: an agent's `oneOf` variant
whose `.toOneOf([…])` branch launches the workflow itself leaves its response schema, a model router does not see such
a route, a code router returning one fails with `StepError.RouterDecision` — so every such branch keeps a
way out (`[graph.recursion-without-exit]`); a launch decided by code past `maxDepth` does not start
and fails its step with `StepError.Child` caused by `LimitError.Depth`
(`.onError(LimitError, …)` takes it). Only direct recursion: a workflow launching one that
launches it is `[graph.mutual-recursion]`. The root's execution budget counts every level; each
level has its own `maxSteps`; `agboss describe` prints `recursive: maxDepth 3, on the
last level: researcher-agent → TopicReportDto only`. A launch of itself is typed like any child's:
`typeof Self` carries the generated brand, so one project holds recursive workflows with different
finishes.

The whole tree shares one **concurrency cap** (#264): `@Workflow({ executionLimits: { maxConcurrency: 6 } })` of
the root (default 10) — how many executions of the tree, the root and all its descendants, work on a
step at once. A step without a free slot waits in a queue — a throttle, never an error; an execution
waiting at a join, for its child or paused holds no slot (an execution's parallel branches share its
one). The queue serves a parent whose children have all finished first, then the deepest execution,
every 10 s of waiting counting as one level deeper (the application's `Clock`). A launch's
`maxConcurrency` and the cap both hold — the stricter wins; a child workflow's own smaller
`maxConcurrency` limits its subtree (a larger one is `[limits.child-concurrency-above-parent]`,
a warning). Time in the queue does not count toward a quorum's `deadline`. The slots are in-process
under the tree's lease: after a pause or a crash the next pass rebuilds the queue from the unfinished
tasks, and a failing branch (which aborts its siblings) empties it. A slot is an execution, not model load — provider
throughput is `rateLimitPolicy` ([Wiki → FinOps → Concurrency of a tree](https://github.com/agbossjs/agboss/wiki/FinOps#concurrency-of-a-tree-264)).
