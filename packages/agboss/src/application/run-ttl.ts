import { declaredRunTtlOf } from "../flow/decorators/workflow.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { shownLimit } from "../graph/count-limit.js";
import { Ttl, type Milliseconds } from "../units/index.js";
import type { AssembledWorkflow } from "../workflow.js";
import { TurnLimit } from "../config/types.js";
import { memoryMetaOf, windowOf } from "../memory/memory.decorator.js";
import type { AssemblyWarning } from "./start-log.js";

/**
 * How long a finished run stays (#1661): `@Workflow({ runTtl })`, else `@Application({ retention: { runTtl } })`,
 * else — for a workflow with a `@Memory` — the memory's own `ttl`. The framework keeps no run for a duration nobody
 * chose, so a workflow with no memory that gets none of them is `[limits.run-ttl-required]`.
 */

/** A run's retention: a duration, `Ttl.Forever` or `Ttl.None`. */
export type RunTtl = Milliseconds | Ttl;

/** The application's retentions a workflow's `runTtl` falls back on. */
export interface RunTtlDefaults {
  /** `retention.runTtl`, or `retention.idleThreadTtl` — its older name — when that is not set. */
  readonly runTtl?: RunTtl | undefined;
}

/** Whether a workflow has a memory (its own or a reader's): what reads its threads' earlier turns. */
export const isStateful = (workflow: Pick<AssembledWorkflow, "memories">): boolean =>
  (workflow.memories?.memories.length ?? 0) > 0;

/** What is wrong with a `runTtl`, or `undefined`: a duration above 0, `Ttl.Forever` or `Ttl.None` and nothing else. */
export function runTtlProblem(value: unknown): string | undefined {
  if (value === Ttl.Forever || value === Ttl.None) return undefined;
  if (typeof value === "number" && value > 0 && value < Number.POSITIVE_INFINITY) return undefined;
  return `runTtl: ${shownLimit(value)}, not a duration above 0, Ttl.Forever or Ttl.None`;
}

/**
 * The retention of a workflow's finished runs and their metadata: the `ttl` of its own memory (a `Ttl.Forever`
 * included), else its own `runTtl`, else the application's.
 * `undefined`: none was chosen — a workflow with no memory then fails `[limits.run-ttl-required]`.
 */
export function effectiveRunTtlOf(
  workflow: Pick<AssembledWorkflow, "graph" | "memories">,
  defaults: RunTtlDefaults,
): RunTtl | undefined {
  return workflow.memories?.threadTtl ?? declaredRunTtlOf(workflow.graph.type) ?? defaults.runTtl;
}

/** The fix every message of the family shows. */
const HINT = "@Workflow({ runTtl: days(7) }) keeps a finished run for 7 days";

/**
 * `[limits.run-ttl-required]`: a workflow with no `@Memory` and neither its own `runTtl` nor the application's —
 * the rows it leaves would stay for ever by an accident. `[limits.run-ttl-invalid]`: a value that is none of a
 * duration above 0, `Ttl.Forever` or `Ttl.None`. `[limits.run-ttl-conflicts-with-memory]`: `Ttl.None` on a workflow
 * whose memory exists to remember its thread.
 */
export function runTtlViolations(
  workflows: readonly AssembledWorkflow[],
  defaults: RunTtlDefaults,
): RuleViolation[] {
  return workflows.flatMap((workflow): RuleViolation[] => {
    const { name } = workflow.config;
    // read as written: a JavaScript caller may give anything
    const own: unknown = declaredRunTtlOf(workflow.graph.type);
    const problem = own === undefined ? undefined : runTtlProblem(own);
    if (problem !== undefined)
      return [violation("limits.run-ttl-invalid", `${name} has ${problem} — ${HINT}`, [name])];
    if (isStateful(workflow)) {
      // `Ttl.None` the workflow wrote, or one it inherits from the application: a memory of its agents alone sets no
      // `threadTtl`, so the application's `Ttl.None` would empty its threads at every look (review 0.1.4, C2)
      const inherited = own === undefined && effectiveRunTtlOf(workflow, defaults) === Ttl.None;
      if (own !== Ttl.None && !inherited) return [];
      return [
        violation(
          "limits.run-ttl-conflicts-with-memory",
          inherited
            ? `${name} has a @Memory, which keeps its thread for its own ttl, and inherits retention.runTtl: Ttl.None, which keeps no run — set its own @Workflow({ runTtl }) or a memory ttl, or give the application a duration`
            : `${name} has a @Memory, which keeps its thread for its own ttl, and runTtl: Ttl.None, which keeps no run — drop runTtl, or drop the memory`,
          [name],
        ),
      ];
    }
    if (effectiveRunTtlOf(workflow, defaults) !== undefined) return [];
    return [
      violation(
        "limits.run-ttl-required",
        `${name} has no @Memory and sets no runTtl, and its application sets no retention.runTtl — ${HINT}; Ttl.Forever keeps it for ever and Ttl.None keeps none`,
        [name],
      ),
    ];
  });
}

const WARNING_HINT =
  "set a finite duration (hours(24), days(7)) or Ttl.None, or bound the turns with @Memory({ maxKeptTurns })";

/**
 * `[retention.unbounded-storage]`: a workflow whose run rows grow for ever — `runTtl: Ttl.Forever` with no
 * `@Memory` (every run leaves a record that nothing removes), or a memory with `ttl: Ttl.Forever` whose turns are never
 * pruned either (`maxKeptTurns: Ttl.Forever`, or a reader that sees every turn). A warning, an error under
 * `language: { warnings: error }`.
 */
export function unboundedStorageWarnings(
  workflows: readonly AssembledWorkflow[],
  defaults: RunTtlDefaults,
): readonly AssemblyWarning[] {
  return workflows.flatMap((workflow): AssemblyWarning[] => {
    const { name } = workflow.config;
    const memories = workflow.memories?.memories ?? [];
    if (memories.length === 0)
      return effectiveRunTtlOf(workflow, defaults) === Ttl.Forever
        ? [
            {
              code: "retention.unbounded-storage",
              message: `${name} has runTtl: Ttl.Forever and no @Memory: every run leaves a record and its tree's rows, and nothing ever removes them — ${WARNING_HINT}`,
            },
          ]
        : [];
    const unbounded = memories.filter((memory) => {
      const meta = memoryMetaOf(memory.type);
      return (
        memory.ttl === Ttl.Forever &&
        meta !== undefined &&
        (memory.maxKeptTurns === Ttl.Forever || windowOf(meta) === TurnLimit.All)
      );
    });
    return unbounded.map((memory) => ({
      code: "retention.unbounded-storage",
      message: `${name}: ${memory.name} has ttl: Ttl.Forever and keeps every turn (maxKeptTurns: Ttl.Forever or a window of TurnLimit.All): its threads grow for ever — ${WARNING_HINT}`,
    }));
  });
}
