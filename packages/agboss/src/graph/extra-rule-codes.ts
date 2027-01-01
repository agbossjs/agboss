import type { EvalRuleCode } from "../eval/suite/eval-rule-codes.js";
import type { FileRuleCode } from "../files/file-rule-codes.js";
import type { ModelProviderRuleCode } from "../models/model-rule-codes.js";
import type { PiiRuleCode } from "../pii/pii-rule-codes.js";

/** Codes of `@Application({ storage })` and its three storage components (#1321). */
export type StorageRuleCode =
  | "storage.not-a-storage"
  | "storage.driver-invalid"
  | "storage.database-required"
  | "storage.cluster-needs-durable-lease-store"
  | "storage.object-driver-needs-database"
  | "storage.providers-conflict"
  | "storage.retention-conflict"
  | "storage.secret-shared"
  | "storage.rotating-encryption-secret"
  | "storage.iam-url-has-password"
  | "storage.iam-tls-required"
  | "storage.ttl-invalid";

/** Codes of an `@A2AEndpoint`: its ttl, and a start listed twice (#1320). */
export type A2AEndpointRuleCode = "a2a.ttl-invalid" | "a2a.duplicate-skill";

/** Codes of the pause targets, their channels, selectors, interpreters and listeners (#1307, #1310). */
export type PauseTargetRuleCode =
  | "channel.missing-for-target"
  | "channel.ambiguous-for-target"
  | "channel.target-invalid"
  | "channel.ttl-invalid"
  | "channel-selector.no-select-method"
  | "channel-selector.target-invalid"
  | "pause.incompatible-escalation-target"
  | "channel-listener.missing-handler"
  | "channel-listener.unknown-hook"
  | "channel-interpreter.not-an-interpreter"
  | "channel-interpreter.no-interpret-method"
  // a decision model cannot read an external task's answer (#267 PR 3), reported at each workflow's assembly
  | "channel-interpreter.decision-model";

/**
 * Codes of the parallel launches `.inParallel([…])` and `.forEachItem(…)` (#1279, #1280), and of a
 * quorum join's working-time `deadline` (#1306).
 */
export type ParallelLaunchRuleCode =
  | "launch.skip-differs"
  | "launch.for-each-item-no-list"
  | "launch.max-items-handler-required"
  | "calendar.required-for-working-duration";

/** A field of a context subclass that shadows one the framework sets (#1316f). */
export type ContextRuleCode = "context.reserved-field";

/** A decorator was given an option it does not take (#1313, #1318, #1324). */
export type DecoratorRuleCode = "decorator.unknown-option";

/**
 * `@Workflow({ historyTtl })` is left out (`limits.history-ttl-required`) or is no duration above 0,
 * `Ttl.Forever` or `Ttl.None` (`limits.history-ttl-invalid`) (#1318).
 */
export type HistoryTtlRuleCode =
  | "limits.history-ttl-required"
  | "limits.history-ttl-invalid"
  // a history store that does not sweep by workflow, and a duration where no history is kept
  | "store.history-ttl-unsupported"
  | "retention.history-not-kept";

/**
 * The reflection policy (#1664): a rollup or sample TTL that is no finite duration (`reflection.unbounded-ttl`), a ring that
 * is no whole number of 0 to 200 (`reflection.invalid-reservoir`), a bucket that is no hour and no day (`reflection.invalid-window`),
 * a threshold that is no duration (`reflection.invalid-duration`), a live judge that is none (`reflection.invalid-judge`).
 */
export type ReflectionRuleCode =
  | "reflection.unbounded-ttl"
  | "reflection.invalid-reservoir"
  | "reflection.invalid-window"
  | "reflection.invalid-duration"
  | "reflection.invalid-judge";

/**
 * `@Workflow({ runTtl })` (#1661): a workflow with no `@Memory` sets none and its application sets none
 * (`limits.run-ttl-required`), a value that is no duration above 0, `Ttl.Forever` or `Ttl.None`
 * (`limits.run-ttl-invalid`), `Ttl.None` beside a `@Memory` (`limits.run-ttl-conflicts-with-memory`); and the warning
 * `retention.unbounded-storage` of a workflow whose run rows grow for ever.
 */
export type RunTtlRuleCode =
  | "limits.run-ttl-required"
  | "limits.run-ttl-invalid"
  | "limits.run-ttl-conflicts-with-memory"
  | "retention.unbounded-storage";

/** Codes of `@Application({ schedules })` (#1615), reported at assembly; the last one is a warning. */
export type ScheduleRuleCode =
  | "schedule.not-a-schedule"
  | "schedule.duplicate-name"
  | "schedule.start-unlisted"
  | "schedule.cron-invalid"
  | "schedule.cron-unreachable"
  | "schedule.timezone-required"
  | "schedule.timezone-invalid"
  | "schedule.interval-invalid"
  | "schedule.input-missing"
  | "schedule.input-conflict"
  | "schedule.input-invalid"
  | "schedule.misfire-grace-invalid"
  | "schedule.calendar-search-window-invalid"
  | "schedule.option-invalid"
  | "schedule.misfire-grace-too-short-for-scale-to-zero";

/** The rule codes that live beside their feature, not in the one list. */
export type ExtraRuleCode =
  | A2AEndpointRuleCode
  // how much of a thread a memory keeps (#1661), reported at each workflow's assembly
  | "memory.kept-history-required"
  // a dry run's `simulate` (#1620): on a read-only step, or reaching a write
  | "effect.simulate-on-read-only"
  | "effect.simulate-writes"
  // an agent's declared spin protection (#1525), reported at assembly by `src/graph/agent-loop/limits.ts`
  | "limits.loop-policy-invalid"
  // the tenants' share of the durable queues (#1616), reported by `src/application/queue-fairness.ts`
  | "limits.max-concurrent-per-tenant-invalid"
  | "application.fair-queue-required"
  // `recovery.maxTakeovers` (#1878), reported by `src/application/recovery-options.ts`
  | "limits.max-takeovers-invalid"
  // a declared `softLimits` (#1550): a factor not above 1 or a ceiling not above 0
  | "soft-limits.invalid-threshold"
  | ContextRuleCode
  | DecoratorRuleCode
  // a @Rag's embedding model served by one embeddings provider, its `dimensions` a whole number from 1 (#1519)
  | "model.unserved-embedding-model"
  | "rag.invalid-dimensions"
  // a @Rag's retrieval well formed and served by its source's capabilities (#1551)
  | "rag.invalid-retrieval"
  | "rag.invalid-fusion"
  | "rag.unsupported-capability"
  // a source that builds an index says when it holds nothing, reported by `src/rag/empty-index-checks.ts`
  | "rag.empty-check-missing"
  | EvalRuleCode
  | FileRuleCode
  | HistoryTtlRuleCode
  // `holdPolicy`'s rules (#1552), reported at assembly by `src/flow/analyse/rules/hold-policy-rules.ts`
  | "hold-policy.ttl-on-unreadable"
  | "hold-policy.ttl-without-undo"
  | "hold-policy.action-on-unrecognised"
  | "hold-policy.invalid-channel"
  | "hold-policy.invalid-duration"
  | "hold-policy.invalid-assignees"
  // the ask's warning (#1571): a level that names a channel beside `enabled: false`, reported by `start-log.ts`
  | "ask.channel-ignored"
  // a records store that names no backend (#1614), a warning of `start-log.ts`: its builds are recorded without a proof of the lease
  | "application.records-backend-undeclared"
  // how many answered executions an instance tries to take at once (#1614), reported at the application's assembly
  | "limits.max-answer-takes-invalid"
  | ModelProviderRuleCode
  | ParallelLaunchRuleCode
  | PauseTargetRuleCode
  | PiiRuleCode
  | ReflectionRuleCode
  | RunTtlRuleCode
  | ScheduleRuleCode
  | StorageRuleCode;
