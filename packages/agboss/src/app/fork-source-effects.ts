import { componentOf } from "../components/metadata.js";
import type { Class } from "../components/injection.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call.repository.js";
import { OutboundCallStatus } from "../infrastructure/outbound-call-status.js";
import { reachableNodes } from "./fork-effects.js";
import type { ForkRehydrated, ForkSourceEffect } from "./fork-types.js";

/**
 * What the source wrote that a live fork can reach again (#1621). A fork is a new execution: the idempotency keys of its
 * steps are its own, so a write the source made under a step's key is made again when the fork gets there. Only a call
 * under a business key can be answered by the one the source completed: when the fork asks under the same key, and that is kept. Read before the fork's first step, and told to
 * the person who forks (`ForkProvenance.sourceEffects`).
 */

/** The names of the tools that say they only read; one that says nothing is taken to write. */
const readOnlyTools = (classes: readonly Class[]): ReadonlySet<string> =>
  new Set(
    classes.flatMap((type) => {
      const meta = componentOf(type);
      return meta?.kind === "tool" && meta.meta.effect === "read-only" ? [meta.meta.name] : [];
    }),
  );

interface Step {
  readonly nodeId: string;
  readonly visitNumber: number;
}
const textOf = (step: Step): string => `${step.nodeId}:${String(step.visitNumber)}`;

/** Whether the business key of a call can be answered by what the source completed under it: which key the fork will use, nobody knows yet. */
const liveAnswerOf = (
  call: Pick<OutboundCallRecord, "businessKeyHash" | "status">,
): ForkSourceEffect["onLiveFork"] =>
  call.businessKeyHash !== undefined && call.status === OutboundCallStatus.Completed
    ? "replayed-under-same-key"
    : "may-repeat";

/** The source's writes at the steps a fork from `state` can reach, in the order the source made them. */
export function sourceEffectsOf(
  record: ExecutionHistoryRecord,
  graph: RuntimeGraph,
  state: ForkRehydrated,
  // Stryker disable next-line ArrayDeclaration: equivalent — componentOf looks up a WeakMap and returns undefined for a string element, yielding the empty set
  toolClasses: readonly Class[] = [],
): readonly ForkSourceEffect[] {
  const reachable: ReadonlySet<string> = new Set(
    reachableNodes(graph, [state.target.nodeId]).map((node) => node.id),
  );
  const place = new Map(record.steps.map(({ step }, index) => [textOf(step), index]));
  const effectOf = (
    step: Step,
    component: string,
    kind: ForkSourceEffect["kind"],
    onLiveFork: ForkSourceEffect["onLiveFork"] = "may-repeat",
  ): readonly ForkSourceEffect[] =>
    reachable.has(step.nodeId)
      ? [
          {
            step: textOf(step),
            component,
            kind,
            isBeforeFork: (place.get(textOf(step)) ?? Infinity) < state.target.index,
            onLiveFork,
          },
        ]
      : [];
  const steps = record.steps.flatMap(({ step }) => {
    const declaration = graph.nodes.get(step.nodeId)?.declaration;
    if (declaration?.kind === ComponentKind.Workflow)
      return effectOf(step, step.component.name, "workflow");
    if (declaration?.kind !== ComponentKind.Action || declaration.options.effect === "read-only")
      return [];
    return effectOf(step, step.component.name, "action");
  });
  const reading = readOnlyTools(toolClasses);
  const tools = record.toolCalls
    .filter(({ step }) => !reading.has(step.component.name))
    .flatMap(({ step }) => effectOf(step, step.component.name, "tool"));
  // Stryker disable next-line ArrayDeclaration: equivalent — a stand-in string has executionId undefined, which never matches record.executionId
  const calls = (record.outboundCalls ?? [])
    .filter((call) => call.executionId === record.executionId)
    .flatMap((call) =>
      effectOf(call.step, `${call.target}.${call.operation}`, "outbound-call", liveAnswerOf(call)),
    );
  return [...steps, ...tools, ...calls];
}
