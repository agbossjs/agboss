/**
 * The release each rule code first appeared in (#1455): the first release whose source holds the code,
 * read from the tags `v0.1.0` and `v0.1.1`; a code in neither and not in the `0.1.3` block is new in 0.1.2. One block per release,
 * codes separated by spaces; read by `rule-statements.ts`. The block `promoted` lists the warnings of
 * 0.1.1 that are errors since 0.1.2, because a guarantee rests on each (#1455, decision 32).
 */
export const SINCE_TEXT = `
0.1.0:
  a2a.no-contract a2a.no-url action.committer-not-an-action action.committer-without-compensator
  action.compensator-compensates action.compensator-not-an-action action.invalid-compensator-input
  action.self-compensation agent.dynamic-options application.ambiguous-start
  application.duplicate-workflow application.in-memory-child-queue
  application.in-memory-cost-ledger application.in-memory-execution-history
  application.in-memory-pauses application.no-workflows application.not-a-workflow
  arbiter.not-an-arbiter budget.application-budget-required
  budget.duplicate-default-execution-budget budget.duplicate-execution-budget
  budget.execution-budget-required budget.not-a-budget budget.tenant-budget-required
  channel.shared-interpreter channel.wrong-tool context.not-declared context.prompt-unused
  di.ambiguous-implementation di.conflicting-values di.infrastructure-in-workflow
  di.instance-provider di.undecorated-provider dto.duplicate-name dto.name
  environment.invalid-value eval.duplicate-case eval.unknown-start federation.duplicate-application
  federation.incompatible-schema federation.missing-target federation.snapshot-schema
  federation.version-not-bumped flow.ambiguous-field flow.analysis-too-large
  flow.committer-unreachable flow.compensation-out-of-order flow.continuation-twice
  flow.duplicate-error-handler flow.path-too-deep flow.quorum-impossible flow.shared-node-inline
  flow.single-entry-own-path flow.text-agent-target flow.uncommitted-action
  flow.uncompensated-action flow.unused-output graph.ambiguous-start
  graph.child-without-failure-finish graph.choose-from-non-router graph.cycle-without-max-visits
  graph.dead-end graph.duplicate-node-name graph.limit-handler-uses-model graph.mutual-recursion
  graph.next-after-workflow-finish graph.no-matching-start graph.no-workflow-start graph.not-a-node
  graph.recursion-without-depth graph.recursion-without-exit graph.unreachable-node
  graph.wrong-kind guardrail.exclude-not-inherited guardrail.missing-handler
  guardrail.missing-refusal guardrail.no-model-call guardrail.no-prompt guardrail.not-a-guardrail
  guardrail.output-on-router guardrail.refusal-twice guardrail.threshold-invalid
  health.duplicate-name health.not-a-health-check input.missing-on-path input.never-produced
  input.outdated-on-path input.several-on-path judge.model-on-code-judge judge.no-model
  judge.same-model-family launch.branch-continued launch.branch-outdates-sibling
  launch.item-not-read launch.join-required limits.branch-exceeds-max-steps
  limits.child-concurrency-above-parent limits.max-concurrent-executions-invalid
  limits.max-concurrent-steps-invalid limits.max-mesh-hops-invalid limits.max-steps-too-low
  limits.max-steps-unused mesh.duplicate-peer mesh.invalid-key model-provider.both-modes
  model.no-matching-endpoint model.no-tool-calling name.kind-suffix observer.no-hooks
  observer.unknown-hook pii.conflicting-rules pii.exclude-not-inherited pii.kind-needs-model
  pii.missing-refusal pii.not-a-policy pii.unused-refusal prompt.input-in-instructions
  prompt.unknown-variable router.duplicate-route router.empty-input router.no-prompt
  router.routes-mismatch skills.local-edit skills.no-framework skills.setting-invalid
  skills.sync-failed skills.unmanaged-file spend.outside-step
  tool-interceptor.exclude-not-inherited tool-interceptor.missing-handler
  tool-interceptor.not-an-interceptor tool.duplicate-name tool.name-invalid tool.name-too-long
  tools.max-result-size-invalid types.no-flow types.not-written types.unexported-class
  vcr.stale-cassette
0.1.1:
  eval.judge-missing-provider prompt.bare-text
  a2a.cost-per-call-invalid a2a.duplicate-skill a2a.endpoint-description-required
  a2a.file-options-invalid a2a.file-store-not-shared a2a.file-store-required
  a2a.inline-files-without-store a2a.message-skill-child a2a.message-skill-compensation
  a2a.message-skill-effect a2a.message-skill-pause a2a.message-skill-tool
  a2a.message-store-not-shared a2a.nested-file-field a2a.skill-file-policy-exceeds-workflow
  a2a.skill-tags a2a.task-store-not-shared a2a.ttl-invalid a2a.unknown-finish
  a2a.unknown-skill-option a2a.unpriced-foreign-peer agent.duplicate-rag
  application.duplicate-endpoint application.endpoint-unknown-start application.endpoint-unlisted
  application.idempotency-key-required application.isolated-worker-invalid
  application.lease-check-not-atomic application.not-an-endpoint application.retention-invalid
  application.store-backend-mismatch application.store-backend-undeclared
  application.store-descriptor-invalid arbiter.branch-has-no-output arbiter.duplicate-target
  arbiter.model-without-arbiter-model arbiter.unhandled-target arbiter.unknown-target
  budget.conflicting-limit budget.missing-limit calendar.required-for-working-duration
  channel-interpreter.decision-model channel-interpreter.no-interpret-method
  channel-interpreter.not-an-interpreter channel-listener.duplicate-name
  channel-listener.missing-handler channel-listener.unknown-hook channel-selector.no-select-method
  channel-selector.target-invalid channel.ambiguous-for-target channel.missing-for-target
  channel.target-invalid channel.ttl-invalid context.reserved-field decorator.unknown-option
  dto.ambiguous-one-of dto.cyclic dto.no-metadata dto.not-plain-data dto.undecorated-field
  environment.missing-variable eval.judge-wrong-output prompt.missing-file prompt.path-as-text
  file-policy.invalid file-policy.not-a-file-policy file-policy.ttl-required-on-workflow
  files.answer-file-unseen files.history-needs-store files.invalid-setting files.no-redactor
  files.redacted-needs-store files.redactor-values-withheld flow.one-of-ambiguous
  flow.one-of-not-exhaustive http.not-an-authenticator input.history-max-previous judge.bad-prompt
  judge.bad-threshold judge.declarative-with-deps judge.declarative-with-judge
  judge.threshold-without-prompt judge.wrong-output judge.zero-retries launch.for-each-item-no-list
  launch.max-items-handler-required launch.skip-differs launch.unjoinable-output
  limits.count-invalid limits.history-ttl-invalid limits.history-ttl-required
  limits.max-steps-above-0.1.0-default limits.max-steps-below-worst-case limits.timeout-invalid
  memory.conflicting-compaction memory.invalid-setting memory.not-a-memory
  memory.uncompacted-turns-invalid mesh.limit-invalid mesh.not-a-mesh mesh.peer-without-keys
  mesh.unknown-endpoint model-provider.fallback-cycle model.duplicate-provider-name
  model.incompatible-fallback-provider model.incompatible-provider model.missing
  model.missing-provider model.price-invalid name.not-kebab-case observer.duplicate-name
  observer.not-an-observer pause.incompatible-escalation-target pause.remind-before-below-tick
  pause.remind-before-invalid pause.remind-before-working-without-working-timeout
  pii.duplicate-target pii.original-file pii.redacted-needs-kinds pii.secret-required
  prompt.invalid-variable prompt.secret-in-instructions prompt.unused-variable
  rag.custom-scope-missing-resolver rag.not-a-reranker rag.rerank-invalid rag.scope-required
  skills.link-blocked skills.link-failed skills.outside-project skills.shadowed
  storage.cluster-needs-durable-lease-store storage.database-required storage.driver-invalid
  storage.not-a-storage storage.providers-conflict storage.retention-conflict storage.secret-shared
  storage.ttl-invalid tool-interceptor.duplicate-hook tool-interceptor.duplicate-tool-name
  tool-interceptor.override-drops-target tool-interceptor.target-not-a-tool
  tool-interceptor.unknown-hook tool-interceptor.unresolved-tool vcr.record-in-ci
  workflow.file-policy-required working-calendar.duplicate-name working-calendar.invalid
0.1.3:
  model.unserved-embedding-model rag.invalid-dimensions rag.invalid-retrieval rag.invalid-fusion
  rag.unsupported-capability
  tool.missing-preferred-tool tool.unknown-parameter-prompt limits.loop-policy-invalid
  soft-limits.invalid-threshold
  gate.period-budget-needs-store
  hold-policy.ttl-on-unreadable hold-policy.ttl-without-undo hold-policy.invalid-channel
  hold-policy.invalid-duration
0.1.4:
  rag.empty-check-missing
  application.records-backend-undeclared
  ask.channel-ignored hold-policy.action-on-unrecognised hold-policy.invalid-assignees
  limits.max-answer-takes-invalid
  limits.run-ttl-required limits.run-ttl-invalid limits.run-ttl-conflicts-with-memory
  memory.kept-history-required
  limits.max-concurrent-per-tenant-invalid limits.max-takeovers-invalid application.fair-queue-required
  retention.unbounded-storage
  reflection.unbounded-ttl reflection.invalid-reservoir reflection.invalid-window reflection.invalid-duration
  reflection.invalid-judge
  store.history-ttl-unsupported retention.history-not-kept
  pii.timeout-invalid pii.max-match-length-invalid
  schedule.calendar-search-window-invalid schedule.cron-invalid schedule.cron-unreachable schedule.duplicate-name
  schedule.input-conflict schedule.input-invalid schedule.input-missing schedule.interval-invalid
  schedule.misfire-grace-invalid schedule.misfire-grace-too-short-for-scale-to-zero schedule.not-a-schedule
  schedule.option-invalid schedule.start-unlisted schedule.timezone-invalid schedule.timezone-required
  vcr.targets-with-replay vcr.unknown-mode vcr.unknown-target
  environment.secret-fetch-failed storage.rotating-encryption-secret
  storage.iam-url-has-password storage.iam-tls-required
  storage.object-driver-needs-database
  model.unpinned-alias
promoted:
  flow.committer-unreachable limits.max-steps-below-worst-case a2a.unpriced-foreign-peer
`;
