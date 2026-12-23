import type { ExtraRuleCode } from "./extra-rule-codes.js";
/** Codes of the assembly rules — stable, for people and for tests. */
export type RuleCode =
  | "graph.not-a-node"
  | "graph.choose-from-non-router"
  | "graph.duplicate-node-name"
  | "graph.no-workflow-start"
  | "graph.unreachable-node"
  | "graph.dead-end"
  | "graph.next-after-workflow-finish"
  | "router.routes-mismatch"
  | "router.no-prompt"
  // the flow v2 rules (#272 PR 2, #270), reported by `src/flow/analyse`
  | "graph.wrong-kind"
  | "graph.cycle-without-max-visits"
  | "flow.shared-node-inline"
  | "flow.single-entry-own-path"
  | "flow.continuation-twice"
  | "flow.one-of-not-exhaustive"
  | "flow.one-of-ambiguous"
  | "flow.duplicate-error-handler"
  | "flow.path-too-deep"
  | "flow.analysis-too-large"
  | "flow.unused-output"
  | "flow.ambiguous-field"
  | "flow.text-agent-target"
  | "input.missing-on-path"
  | "input.never-produced"
  | "input.several-on-path"
  | "input.history-max-previous"
  // outdating (#271 PR 1), reported by `src/flow/analyse`
  | "input.outdated-on-path"
  | "router.duplicate-route"
  | "router.empty-input"
  // parallel launches (#273 PR 1), reported by `src/flow/analyse`
  | "launch.join-required"
  | "launch.item-not-read"
  | "launch.unjoinable-output"
  | "launch.branch-continued"
  | "launch.branch-outdates-sibling"
  // quorums (#279 PR 1), reported by `src/flow/analyse`
  | "flow.quorum-impossible"
  | "arbiter.not-an-arbiter"
  | "arbiter.unhandled-target"
  | "arbiter.unknown-target"
  | "arbiter.duplicate-target"
  | "arbiter.branch-has-no-output"
  // a code arbiter that names a model or a provider without `ArbiterChatModel` or `ArbiterDecisionModel` in `deps` (#1283b)
  | "arbiter.model-without-arbiter-model"
  // a code arbiter that injects both ArbiterChatModel and ArbiterDecisionModel (#1463)
  | "arbiter.both-model-kinds"
  // child workflows (#263 PR 1), reported by `src/flow/analyse`
  | "graph.no-matching-start"
  | "graph.ambiguous-start"
  | "graph.child-without-failure-finish"
  | "graph.limit-handler-uses-model"
  // recursion (#264 PR 1), reported by `src/flow/analyse`
  | "graph.recursion-without-depth"
  | "graph.recursion-without-exit"
  | "graph.mutual-recursion"
  // the tree's concurrency cap (#264 PR 2), reported by `src/flow/analyse`
  | "limits.max-concurrent-executions-invalid"
  | "limits.child-concurrency-above-parent"
  // declared action compensation (#339 PR 1), reported by `src/flow/analyse`
  | "action.compensator-not-an-action"
  | "action.committer-not-an-action"
  | "action.self-compensation"
  | "action.compensator-compensates"
  | "action.invalid-compensator-input"
  | "action.committer-without-compensator"
  | "flow.uncompensated-action"
  | "flow.uncommitted-action"
  | "flow.compensation-out-of-order"
  | "flow.committer-unreachable"
  // the instance's cap on steps (#332), reported at the application's assembly
  | "limits.max-concurrent-steps-invalid"
  // the tenants' share of the durable queues (#1616)
  | "limits.max-concurrent-per-tenant-invalid"
  | "limits.max-mesh-hops-invalid"
  // a timer-backed duration above its documented maximum (#1141): it would fire at once
  | "limits.timeout-invalid"
  // user code with no wall-clock bound through the cascade (#1462, decision 83)
  | "limits.timeout-required"
  // a model call with no output ceiling through the cascade, or a thinking with no bound (#1462)
  | "limits.max-tokens-required"
  | "limits.max-tokens-invalid"
  | "limits.reasoning-unbounded"
  // a component that asks its own model without a bound on its calls (#1462)
  | "limits.max-model-calls-required"
  | "limits.max-model-calls-invalid"
  // the fenced effects' settings (#500), and their store beside its lease store
  | "application.store-backend-mismatch"
  | "application.store-backend-undeclared"
  // a listed store's static store that is no StoreDescriptor (#825)
  | "application.store-descriptor-invalid"
  // a listed store that opts out of the atomic lease check says no reason (#1455, Decision 104)
  | "application.lease-check-not-atomic"
  // a listed store with no data map (#1470)
  | "store.data-map-missing"
  | "application.idempotency-key-required"
  // an application serving A2A keeps its tasks where its instances share them (#824)
  | "a2a.endpoint-description-required"
  | "a2a.task-store-not-shared"
  | "a2a.message-store-not-shared"
  // effects of tools and actions (#1459)
  | "effect.undeclared"
  | "effect.invalid"
  | "effect.reason-required"
  | "effect.read-only-reaches-write"
  | "effect.idempotent-unprotected"
  | "effect.port-incompatible"
  | "effect.undo-not-idempotent"
  | "effect.read-only-with-undo"
  | "a2a.message-skill-pause"
  | "a2a.message-skill-effect"
  | "a2a.message-skill-tool"
  | "a2a.message-skill-compensation"
  | "a2a.message-skill-child"
  | "a2a.unknown-skill-option"
  | "a2a.file-options-invalid"
  | "a2a.file-store-required"
  | "a2a.file-store-not-shared"
  | "a2a.nested-file-field"
  | "a2a.unknown-finish"
  // an @A2AAgent costPerCall that is no finite number of dollars from 0 (#1382)
  | "a2a.cost-per-call-invalid"
  // a foreign peer with no price (#1455: an error, its spend is invisible to the budgets)
  | "a2a.unpriced-foreign-peer"
  // every retention of @Application({ retention }) (#834)
  | "application.retention-invalid"
  | "mesh.not-a-mesh"
  | "mesh.limit-invalid"
  | "mesh.peer-without-keys"
  | "mesh.unknown-endpoint"
  | "mesh.duplicate-peer"
  | "application.not-an-endpoint"
  | "application.duplicate-endpoint"
  | "application.endpoint-unknown-start"
  | "name.kind-suffix"
  | "name.not-kebab-case"
  | "dto.name"
  | "dto.duplicate-name"
  // a DTO that holds itself through @Nested / @List (#1080)
  | "dto.cyclic"
  // an action's oneOf / polymorphic listOf whose classes one plain value could all satisfy (#1288)
  | "dto.ambiguous-one-of"
  | "tool.name-too-long"
  | "tool.name-invalid"
  // a tool's model-facing links (#1527)
  | "tool.missing-preferred-tool"
  | "tool.unknown-parameter-prompt"
  // a bound on tool results (#336), reported at assembly by `src/components/assemble-tools.ts`
  | "tools.max-result-size-invalid"
  | "limits.max-steps-too-low"
  | "limits.max-steps-below-worst-case"
  // a default maxSteps whose worst case is above 0.1.0's default (#1278, D8)
  | "limits.max-steps-above-0.1.0-default"
  | "limits.branch-exceeds-max-steps"
  | "limits.max-steps-unused"
  // a maxSteps, maxVisits, maxToolCalls or maxRetries that is no whole number from 0 (#1373)
  | "limits.count-invalid"
  | "agent.dynamic-options"
  | "agent.duplicate-rag"
  | "model.no-tool-calling"
  // type generation (#272 PR 3), reported by `src/flow/types`
  | "types.unexported-class"
  // the application (#261), reported at its assembly
  | "application.no-workflows"
  | "application.not-a-workflow"
  | "application.duplicate-workflow"
  | "application.ambiguous-start"
  | "budget.not-a-budget"
  // health checks (#300): every listed class a @HealthCheck, one name each
  | "health.not-a-health-check"
  | "health.duplicate-name"
  // channel listeners (#940, #1310c): decorated, one name each
  | "channel-listener.duplicate-name"
  // budgets at run time (#261 PR 5): every workflow, every tenant and the application capped
  | "budget.execution-budget-required"
  | "budget.duplicate-execution-budget"
  | "budget.duplicate-default-execution-budget"
  | "budget.tenant-budget-required"
  | "budget.missing-limit"
  | "budget.conflicting-limit"
  | "budget.application-budget-required"
  | "di.infrastructure-in-workflow"
  // guardrails (#120 PR 2), reported at each workflow's assembly
  | "guardrail.not-a-guardrail"
  | "guardrail.exclude-not-inherited"
  | "guardrail.missing-refusal"
  | "guardrail.refusal-twice"
  | "guardrail.no-prompt"
  | "guardrail.threshold-invalid"
  | "guardrail.output-on-router"
  | "guardrail.no-model-call"
  // knowledge bases' reranking (#703)
  | "rag.rerank-invalid"
  // a knowledge base's declared tenancy (#796)
  | "rag.scope-required"
  | "rag.custom-scope-missing-resolver"
  | "rag.not-a-reranker"
  // code guardrails (#383): a DecidedBy.Code guardrail's class has its check(text)
  | "guardrail.missing-handler"
  // tool interceptors (#384), reported at each workflow's assembly
  | "tool-interceptor.not-an-interceptor"
  | "tool-interceptor.exclude-not-inherited"
  | "tool-interceptor.missing-handler"
  | "tool-interceptor.target-not-a-tool"
  | "tool-interceptor.duplicate-hook"
  | "tool-interceptor.override-drops-target"
  | "tool-interceptor.unresolved-tool"
  | "tool-interceptor.duplicate-tool-name"
  | "tool-interceptor.unknown-hook"
  // memory (#1303), reported at each workflow's assembly
  | "memory.not-a-memory"
  | "memory.invalid-setting"
  | "memory.uncompacted-turns-invalid"
  | "memory.conflicting-compaction"
  // model providers (#266 PR 1): every model of the application resolves to one provider through its cascade
  | "model.missing-provider"
  | "model.incompatible-provider"
  | "model.missing"
  | "model.price-invalid"
  | "model.duplicate-provider-name"
  | "model-provider.both-modes"
  // contexts (#261 PR 3), reported at the application's assembly
  | "context.prompt-unused"
  // pause targets (#267 PR 1, #1307): tools name their approval, a target's times and calendar
  | "channel.wrong-tool"
  | "channel.shared-interpreter"
  // a channel's poll (#1492): the method, its interval and its ceiling
  | "channel.poll-interval-required"
  | "channel.poll-handler-missing"
  | "channel.poll-interval-too-short"
  | "pause.remind-before-invalid"
  | "pause.remind-before-below-tick"
  // working time (#944): a calendar for every working duration, a grid that has working time
  | "pause.remind-before-working-without-working-timeout"
  | "working-calendar.invalid"
  | "working-calendar.duplicate-name"
  | "di.ambiguous-implementation"
  // typed judges (#262 PR 4, S115): every class an agent answers with is one its judges judge
  | "judge.wrong-output"
  // a judge of its own model family (#396 PR 5): a warning, an error under `language: { warnings: error }`
  | "judge.same-model-family"
  // an agent with judges and no retries (#1290): a warning, an error under `language: { warnings: error }`
  | "judge.zero-retries"
  // eval suites (#396 PR 1), reported when a suite is assembled on its application
  | "eval.unknown-start"
  | "eval.duplicate-case"
  | "eval.judge-wrong-output"
  // child placement (#1286b): IsolatedWorker needs the application's fork entry and a shared child queue
  | "application.isolated-worker-invalid"
  // an agent's files for its model (#899)
  | ExtraRuleCode;
