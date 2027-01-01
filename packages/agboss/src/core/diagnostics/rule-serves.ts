/**
 * The rule codes of the language by what each serves (#1455): one block per class, codes separated by
 * spaces. `rule-statements.ts` reads it; a test holds it against the catalog and the `RuleCode` type.
 * Classes: `S1`-`S9` a guarantee of Wiki → Guarantees; `assumption` components keep no state; `shape` a
 * declaration that is well formed; `naming` a name; `advice` a warning no guarantee rests on;
 * `other-layer` a code the compatibility layer, the project gate or a CLI step reports.
 */
export const SERVES_TEXT = `
S1:
  flow.continuation-twice flow.duplicate-error-handler flow.quorum-impossible
  flow.shared-node-inline flow.single-entry-own-path graph.choose-from-non-router
  graph.cycle-without-max-visits graph.dead-end graph.mutual-recursion
  graph.next-after-workflow-finish graph.no-workflow-start graph.recursion-without-depth
  graph.recursion-without-exit graph.unreachable-node launch.join-required
S2:
  arbiter.branch-has-no-output flow.ambiguous-field flow.analysis-too-large graph.ambiguous-start
  graph.no-matching-start input.missing-on-path input.never-produced input.several-on-path
  launch.for-each-item-no-list launch.item-not-read launch.skip-differs launch.unjoinable-output
S3:
  input.outdated-on-path launch.branch-outdates-sibling
S4:
  arbiter.duplicate-target arbiter.unhandled-target arbiter.unknown-target dto.ambiguous-one-of
  flow.one-of-ambiguous flow.one-of-not-exhaustive router.duplicate-route router.routes-mismatch
S5:
  limits.timeout-required limits.max-tokens-required limits.max-tokens-invalid
  limits.reasoning-unbounded limits.max-model-calls-required limits.max-model-calls-invalid
  launch.max-items-handler-required limits.branch-exceeds-max-steps limits.count-invalid
  limits.max-concurrent-executions-invalid limits.max-concurrent-steps-invalid
  limits.max-takeovers-invalid
  limits.max-answer-takes-invalid
  limits.max-mesh-hops-invalid limits.max-steps-below-worst-case limits.max-steps-too-low
  limits.timeout-invalid limits.loop-policy-invalid soft-limits.invalid-threshold
S6:
  action.committer-not-an-action action.committer-without-compensator
  action.compensator-compensates action.compensator-not-an-action action.invalid-compensator-input
  action.self-compensation flow.committer-unreachable flow.compensation-out-of-order
  flow.uncommitted-action flow.uncompensated-action
  hold-policy.action-on-unrecognised hold-policy.ttl-on-unreadable hold-policy.ttl-without-undo
S7:
  graph.limit-handler-uses-model
S8:
  application.lease-check-not-atomic
  a2a.file-store-not-shared a2a.file-store-required a2a.message-skill-pause
  a2a.message-store-not-shared a2a.task-store-not-shared a2a.unpriced-foreign-peer
  application.ambiguous-start application.endpoint-unknown-start application.fair-queue-required
  application.idempotency-key-required application.isolated-worker-invalid application.no-workflows
  application.not-a-workflow application.not-an-endpoint application.store-backend-mismatch
  application.store-backend-undeclared application.store-descriptor-invalid
  arbiter.both-model-kinds arbiter.model-without-arbiter-model arbiter.not-an-arbiter
  budget.application-budget-required budget.execution-budget-required budget.not-a-budget
  budget.tenant-budget-required calendar.required-for-working-duration
  channel-interpreter.not-an-interpreter channel-selector.target-invalid
  channel.ambiguous-for-target channel.missing-for-target channel.shared-interpreter
  channel.target-invalid channel.wrong-tool context.not-declared di.ambiguous-implementation
  di.conflicting-values di.infrastructure-in-workflow di.instance-provider di.undecorated-provider
  eval.unknown-start file-policy.not-a-file-policy files.answer-file-unseen
  files.history-needs-store files.no-redactor files.redacted-needs-store
  files.redactor-values-withheld guardrail.not-a-guardrail health.not-a-health-check
  judge.both-model-kinds judge.model-on-code-judge judge.no-model memory.not-a-memory
  mesh.unknown-endpoint model-provider.both-modes model-provider.fallback-cycle
  model.incompatible-fallback-provider model.incompatible-provider model.missing
  model.unserved-embedding-model
  model.missing-provider model.price-invalid pause.incompatible-escalation-target pii.not-a-policy
  pii.secret-required rag.not-a-reranker storage.cluster-needs-durable-lease-store
  storage.database-required storage.driver-invalid storage.not-a-storage storage.providers-conflict
  storage.object-driver-needs-database storage.retention-conflict storage.secret-shared
  storage.rotating-encryption-secret storage.iam-url-has-password storage.iam-tls-required
  store.data-map-missing store.history-ttl-unsupported
  schedule.not-a-schedule schedule.start-unlisted
  tool-interceptor.not-an-interceptor
  tool-interceptor.target-not-a-tool tool-interceptor.unresolved-tool workflow.file-policy-required
S9:
  a2a.message-skill-compensation a2a.message-skill-effect a2a.message-skill-tool effect.ambient-io
  effect.idempotent-unprotected effect.invalid effect.port-incompatible effect.read-only-kind
  effect.read-only-reaches-write effect.read-only-with-undo effect.reason-required
  effect.service-undeclared effect.simulate-on-read-only effect.simulate-writes effect.undeclared effect.undo-not-idempotent effect.unprotected-write
assumption:
  state.instance-field state.module-binding state.static-field
shape:
  reflection.unbounded-ttl reflection.invalid-reservoir reflection.invalid-window reflection.invalid-duration
  reflection.invalid-judge
  rag.invalid-dimensions rag.invalid-retrieval rag.invalid-fusion rag.unsupported-capability
  rag.empty-check-missing
  schedule.calendar-search-window-invalid schedule.cron-invalid schedule.cron-unreachable schedule.input-conflict
  schedule.input-invalid schedule.input-missing schedule.interval-invalid schedule.misfire-grace-invalid
  schedule.option-invalid schedule.timezone-invalid schedule.timezone-required
  hold-policy.invalid-channel hold-policy.invalid-duration hold-policy.invalid-assignees
  a2a.cost-per-call-invalid a2a.endpoint-description-required a2a.file-options-invalid
  a2a.message-skill-child a2a.nested-file-field a2a.skill-file-policy-exceeds-workflow
  a2a.ttl-invalid a2a.unknown-finish a2a.unknown-skill-option agent.dynamic-options
  application.retention-invalid budget.conflicting-limit budget.missing-limit
  channel-interpreter.decision-model channel-interpreter.no-interpret-method
  channel-listener.missing-handler channel-listener.unknown-hook channel-selector.no-select-method
  channel.ttl-invalid context.prompt-unused context.reserved-field decorator.unknown-option
  dto.cyclic dto.no-metadata dto.not-plain-data dto.undecorated-field eval.bad-retrieval eval.drift-min-samples-invalid
  eval.expected-error-invalid eval.expected-not-applicable eval.judge-missing-provider eval.judge-wrong-output
  eval.live-repeats-effect eval.node-only-field eval.pareto-invalid eval.pareto-token-twin
  eval.holdout-invalid eval.ratchet-floor-invalid eval.relation-not-applicable eval.runs-invalid eval.slice-empty
  eval.slice-invalid eval.start-or-target eval.target-judges-unsupported eval.tier-invalid
  eval.tolerance-invalid eval.tool-eval-mode-options eval.unknown-target file-policy.invalid file-policy.ttl-required-on-workflow
  files.invalid-setting flow.text-agent-target flow.unused-output graph.not-a-node graph.wrong-kind
  guardrail.exclude-not-inherited guardrail.missing-handler guardrail.missing-refusal
  guardrail.no-model-call guardrail.no-prompt guardrail.output-on-router guardrail.refusal-twice
  guardrail.threshold-invalid input.history-max-previous judge.bad-prompt judge.bad-threshold
  judge.declarative-with-deps judge.declarative-with-judge judge.threshold-without-prompt
  judge.wrong-output launch.branch-continued limits.history-ttl-invalid limits.history-ttl-required
  limits.max-concurrent-per-tenant-invalid limits.max-steps-unused limits.run-ttl-conflicts-with-memory limits.run-ttl-invalid
  limits.run-ttl-required memory.conflicting-compaction memory.invalid-setting memory.kept-history-required
  memory.uncompacted-turns-invalid mesh.invalid-key mesh.limit-invalid mesh.not-a-mesh
  mesh.peer-without-keys model.no-tool-calling observer.no-hooks observer.not-an-observer
  observer.unknown-hook channel.poll-handler-missing channel.poll-interval-required
  channel.poll-interval-too-short pause.remind-before-invalid
  pause.remind-before-working-without-working-timeout pii.conflicting-rules pii.duplicate-target pii.timeout-invalid pii.max-match-length-invalid
  pii.exclude-not-inherited pii.kind-needs-model pii.missing-refusal pii.original-file
  pii.redacted-needs-kinds pii.unused-refusal prompt.bare-text prompt.input-in-instructions
  prompt.invalid-variable prompt.missing-file prompt.path-as-text prompt.secret-in-instructions
  prompt.unknown-variable prompt.unused-variable
  rag.custom-scope-missing-resolver rag.rerank-invalid rag.scope-required router.empty-input
  router.no-prompt storage.ttl-invalid tool-interceptor.duplicate-hook
  tool-interceptor.duplicate-tool-name tool-interceptor.exclude-not-inherited
  tool-interceptor.missing-handler tool-interceptor.override-drops-target
  tool-interceptor.unknown-hook tool.missing-preferred-tool tool.unknown-parameter-prompt
  tools.max-result-size-invalid types.unexported-class working-calendar.invalid
naming:
  a2a.duplicate-skill agent.duplicate-rag application.duplicate-endpoint
  application.duplicate-workflow budget.duplicate-default-execution-budget
  budget.duplicate-execution-budget channel-listener.duplicate-name dto.duplicate-name dto.name
  eval.duplicate-case graph.duplicate-node-name health.duplicate-name mesh.duplicate-peer
  model.duplicate-provider-name name.kind-suffix name.not-kebab-case observer.duplicate-name
  schedule.duplicate-name
  tool.duplicate-name tool.name-invalid tool.name-too-long working-calendar.duplicate-name
advice:
  ask.channel-ignored a2a.inline-files-without-store a2a.skill-tags application.in-memory-child-queue
  application.in-memory-cost-ledger application.in-memory-execution-history
  application.in-memory-pauses application.records-backend-undeclared flow.path-too-deep
  graph.child-without-failure-finish judge.same-model-family judge.zero-retries
  limits.child-concurrency-above-parent limits.max-steps-above-0.1.0-default
  pause.remind-before-below-tick retention.history-not-kept retention.unbounded-storage
  schedule.misfire-grace-too-short-for-scale-to-zero
other-layer:
  a2a.no-contract a2a.no-url application.endpoint-unlisted environment.invalid-value
  environment.missing-variable environment.secret-fetch-failed environment.short-secret-unscrubbed eval.cache-tracked-in-git federation.duplicate-application federation.incompatible-schema
  federation.missing-target federation.snapshot-schema federation.version-not-bumped
  gate.period-budget-needs-store http.not-an-authenticator model.no-matching-endpoint model.unpinned-alias retention.compaction-shorter-than-schedule skills.link-blocked skills.link-failed
  skills.local-edit skills.no-framework skills.outside-project skills.setting-invalid
  skills.shadowed skills.sync-failed skills.unmanaged-file spend.outside-step types.no-flow
  test.agent-needs-test-agent test.incomplete test.missing types.not-written vcr.record-in-ci
  vcr.stale-cassette vcr.targets-with-replay vcr.unknown-mode vcr.unknown-target
`;
