import { byName } from "../core/order.js";
import { statesOf } from "../flow/analyse/dataflow.js";
import { slotOfWrite, SlotStatus, writtenValue } from "../flow/analyse/scope.js";
import type { FlowEdge } from "../flow/analyse/flow-graph.js";
import type { ComponentName } from "../flow/registry.js";
import type { AssembledWorkflow } from "../workflow.js";
import { versionOf } from "../turns/index.js";
import {
  SeenStatus,
  type ResumeEdge,
  type ResumeNode,
  type ResumeRead,
  type ResumeScope,
  type ResumeWrite,
} from "./resume-snapshot.js";

/** What the analyser knows of a node and an edge, as the resume contract keeps it: the scopes that reach a node, what it reads, what an edge writes. */

/** More distinct scopes at a node than this are kept as one: a slot is `current` when every scope holds it, else `maybe`. */
export const MAX_RESUME_SCOPES = 64;

const STATUS_OF: Readonly<Record<SlotStatus, SeenStatus | undefined>> = {
  [SlotStatus.Absent]: undefined,
  [SlotStatus.Current]: SeenStatus.Current,
  [SlotStatus.Outdated]: SeenStatus.Outdated,
  [SlotStatus.Maybe]: SeenStatus.Maybe,
};

const bySlot = (left: { readonly slot: string }, right: { readonly slot: string }): number =>
  byName(left.slot, right.slot);

/** The scopes that reach a node, one per distinct state, or the one that every state implies. */
export function scopesAt(
  bundle: AssembledWorkflow,
  name: string,
): Pick<ResumeNode, "scopes" | "isCollapsed"> {
  const states = statesOf(bundle.graph.analysis.dataflow, name as ComponentName);
  const scopes: ResumeScope[] = states.map((state) =>
    [...state.scope]
      .flatMap(([slot, one]) => {
        const status = STATUS_OF[one.status];
        return status === undefined ? [] : [{ slot, status }];
      })
      .sort(bySlot),
  );
  const distinct = [...new Map(scopes.map((scope) => [versionOf(scope), scope])).values()];
  if (distinct.length <= MAX_RESUME_SCOPES) return { scopes: distinct };
  const slots = new Set(distinct.flatMap((scope) => scope.map(({ slot }) => slot)));
  const collapsed = [...slots].sort().map((slot) => {
    const isEverywhere = distinct.every((scope) =>
      scope.some((one) => one.slot === slot && one.status === SeenStatus.Current),
    );
    return { slot, status: isEverywhere ? SeenStatus.Current : SeenStatus.Maybe };
  });
  return { scopes: [collapsed], isCollapsed: true };
}

export function readsOf(bundle: AssembledWorkflow, name: string): readonly ResumeRead[] {
  return (bundle.graph.analysis.fields.get(name as ComponentName) ?? []).map((field) => ({
    slot: field.slot,
    isRequired: field.isRequired,
    isHistory: field.history !== undefined,
  }));
}

const writeOf = (write: FlowEdge["writes"][number]): ResumeWrite => ({
  slot: slotOfWrite(write),
  isOptional: writtenValue(write.shape).isOptional,
});

export function edgeOf(edge: FlowEdge): ResumeEdge {
  return {
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    writes: edge.writes.map(writeOf),
    ...(edge.join === undefined ? {} : { joinWrites: edge.join.values.map(writeOf) }),
    ...(edge.settled === undefined
      ? {}
      : {
          settled: edge.settled.map((group) => ({ slot: group.slot, isSeveral: group.isSeveral })),
        }),
    ...(edge.error === undefined ? {} : { error: edge.error.name }),
  };
}
