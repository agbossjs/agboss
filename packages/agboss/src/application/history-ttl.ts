import type { ComponentOptions } from "../components/component-options.js";
import type { Provider } from "../components/injection.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import { storeDescriptorOf } from "../infrastructure/store-descriptor.js";
import { ms, Ttl, type Milliseconds } from "../units/index.js";
import type { AssembledWorkflow } from "../workflow.js";
import { implementationsOf } from "./implementations.js";
import type { AssemblyWarning } from "./start-log.js";

/**
 * How long a workflow's kept executions stay (#1318): the shorter of its `@Workflow({ historyTtl })`, as the profiles
 * leave it, and the application's `retention.executionRecords`. `Ttl.Forever` sets no limit of its own.
 */

/** What the rules of a workflow's history read: the application's workflows, options and retention. */
export interface HistoryTtlSources {
  readonly workflows: readonly AssembledWorkflow[];
  readonly componentOptions: ComponentOptions;
  /** `@Application({ retention: { executionRecords } })`; unset: no history is kept. */
  readonly executionRecordRetention?: number | undefined;
}

/** `Ttl.None`: nothing new is kept, and what an earlier version of the application kept is due at once. */
const DUE_AT_ONCE: Milliseconds = ms(0);

/** The workflows that keep their history shorter than the application does, by name; none where no history is kept. */
export function historyTtlsOf(sources: HistoryTtlSources): ReadonlyMap<string, Milliseconds> {
  const { workflows, componentOptions, executionRecordRetention: retention } = sources;
  const ceiling = retention ?? Number.NEGATIVE_INFINITY;
  return new Map(
    workflows.flatMap((workflow): [string, Milliseconds][] => {
      const declared = componentOptions.historyTtlOf(workflow.graph.type);
      const ttl = declared === Ttl.None ? DUE_AT_ONCE : declared;
      return typeof ttl === "number" && ttl < ceiling ? [[workflow.config.name, ttl]] : [];
    }),
  );
}

/** Effective history retention per workflow that keeps history (`min(historyTtl, executionRecords)`); `Ttl.None` and unset retention are omitted. */
export function previewRetentionOf(sources: HistoryTtlSources): ReadonlyMap<string, Milliseconds> {
  const { workflows, componentOptions, executionRecordRetention: retention } = sources;
  if (retention === undefined) return new Map();
  return new Map(
    workflows.flatMap((workflow): [string, Milliseconds][] => {
      const declared = componentOptions.historyTtlOf(workflow.graph.type);
      if (declared === Ttl.None) return [];
      const ttl = typeof declared === "number" ? Math.min(declared, retention) : retention;
      return [[workflow.config.name, ms(ttl)]];
    }),
  );
}

/**
 * `[store.history-ttl-unsupported]`: a workflow keeps its history shorter than the application, and the history store
 * does not declare that it sweeps by workflow — it would keep the records, personal data included, for longer than the
 * workflow says, and nothing would tell.
 */
export function historyStoreViolations(
  application: string,
  providers: readonly Provider[],
  sources: HistoryTtlSources,
): RuleViolation[] {
  const shorter = [...historyTtlsOf(sources).keys()];
  if (shorter.length === 0) return [];
  return implementationsOf(providers)
    .filter(({ contract }) => contract === ExecutionHistoryRepository)
    .filter(({ implementation }) => storeDescriptorOf(implementation).sweepsByWorkflow !== true)
    .map(({ implementation }) =>
      violation(
        "store.history-ttl-unsupported",
        `${implementation.name} does not declare that it removes a workflow's records at a cutoff of its own, and it is asked to for ${shorter.join(", ")} (a historyTtl shorter than retention.executionRecords): those records would stay for the application's retention — read the second argument of deleteExpired(cutoff, cutoffsByWorkflow) and declare static store = { backend, sweepsByWorkflow: true } (executionHistoryContract checks both), or set historyTtl: Ttl.Forever`,
        [application],
      ),
    );
}

/** `[retention.history-not-kept]`: a workflow asks for a duration in an application that keeps no history at all. */
export function historyNotKeptWarnings(sources: HistoryTtlSources): readonly AssemblyWarning[] {
  if (sources.executionRecordRetention !== undefined) return [];
  return sources.workflows
    .filter(({ graph }) => typeof sources.componentOptions.historyTtlOf(graph.type) === "number")
    .map(({ config }) => ({
      code: "retention.history-not-kept",
      message: `${config.name} sets a historyTtl duration, and its application sets no retention.executionRecords: no history is kept at all, so the duration does nothing — set @Application({ retention: { executionRecords: days(30) } }), or historyTtl: Ttl.None`,
    }));
}
