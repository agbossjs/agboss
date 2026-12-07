import { definedOf } from "../../../infrastructure/clock.js";
import { ComponentKind } from "../../runtime/records.js";
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import type { ComponentName } from "../../registry.js";
import { statesOf, witnessSteps, type ScopeState, type WitnessStep } from "../dataflow.js";
import type { ResolvedField } from "../fields.js";
import { stepOf } from "../launches.js";
import type { OutdatingStep } from "../outdating.js";
import { scopeKey, slotLabel, slotOf, SlotStatus, type SlotKey } from "../scope.js";
import type { AnalysisContext } from "./context.js";

/**
 * `[input.outdated-on-path]` (#271 rule 6, AC2, AC5): a field — required or `optional` — whose slot
 * holds an outdated value in some reachable scope of its node. A field never reads an outdated
 * value and never falls back to an older one, so the graph does not assemble. The message names
 * the shortest path to that scope and the step that outdated the value: what it was built from (or
 * what it is about) and who replaced it. A `historyOf(XDto)` field is not checked here: its earlier
 * versions are what it reads (#299 S56), and a path without a current `XDto` is
 * `[input.missing-on-path]` (`data-inputs.ts`).
 */

const isOutdated = (state: ScopeState, field: ResolvedField): boolean =>
  slotOf(state.scope, field.slot).status === SlotStatus.Outdated;

/** The two witness steps around the step where the field's value became outdated. */
interface OutdatingSite {
  readonly before: WitnessStep;
  readonly after: WitnessStep;
}

/** The last step of the witness where the field's value became outdated (it stays so after it). */
function outdatingSite(
  steps: readonly WitnessStep[],
  field: ResolvedField,
): OutdatingSite | undefined {
  const sites = steps.slice(1).map((after, index): OutdatingSite => ({
    before: definedOf(
      steps[index],
      // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
      "a witness step before another exists",
    ),
    after,
  }));
  return sites
    .reverse()
    .find(
      ({ before, after }) => isOutdated(after.state, field) && !isOutdated(before.state, field),
    );
}

/** The outdating of one witness step, replayed: the edge taken and the cascade it ran. */
function replay(context: AnalysisContext, site: OutdatingSite): OutdatingStep | undefined {
  const { provenance } = context.dataflow;
  const { before, after } = site;
  // an edge of another node writes its own producers into the scope: only the edge taken gives the state found
  return context.graph.edges
    .flatMap((edge) => stepOf(edge, before.state.scope, provenance))
    .find((step) => scopeKey(step.scope) === after.state.key);
}

/**
 * The cascade from a slot back to the replaced value it started at. Every slot is outdated once, by one cause, and a
 * replaced or written slot is never outdated: the causes form a forest, and the chain ends at its root.
 */
function causeChain(step: OutdatingStep, slot: SlotKey): readonly SlotKey[] {
  const chain: SlotKey[] = [];
  for (let cause = step.causes.get(slot); cause !== undefined; cause = step.causes.get(cause))
    chain.push(cause);
  return chain;
}

/** Why the value is outdated: `built from DraftDto, replaced by writer-agent`. */
function reasonOf(
  context: AnalysisContext,
  steps: readonly WitnessStep[],
  field: ResolvedField,
): string {
  // the state found is outdated and every path starts at an empty scope: a step of the witness outdated the value, and
  // replaying the edge taken gives the state and the cascade that did it
  const site = definedOf(
    outdatingSite(steps, field),
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "an outdated value was outdated by a step of the path",
  );
  const step = definedOf(
    replay(context, site),
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "the edge a witness step took gives its state",
  );
  const [first, ...later] = causeChain(step, field.slot);
  const direct = definedOf(
    first,
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "an outdated value has the cause that outdated it",
  );
  const root = later[later.length - 1] ?? direct;
  const how = `built from ${slotLabel(direct)}`;
  const writer = site.before.node;
  return direct === root
    ? `${how}, replaced by ${writer}`
    : `${how}, outdated when ${writer} replaced ${slotLabel(root)}`;
}

function fieldViolation(
  context: AnalysisContext,
  node: ComponentName,
  field: ResolvedField,
): RuleViolation | undefined {
  const found = statesOf(context.dataflow, node).find((state) => isOutdated(state, field));
  if (found === undefined) return undefined;
  const steps = witnessSteps(context.dataflow, { node, key: found.key });
  const path = steps.map((step) => step.node).join(" → ");
  const message =
    `${field.label} is outdated on the path ${path} (${reasonOf(context, steps, field)}) — ` +
    `renew it on that path before ${node}, or read it before it is outdated`;
  return violation("input.outdated-on-path", message, [node]);
}

export function outdatedRules(context: AnalysisContext): readonly RuleViolation[] {
  return [...context.fields].flatMap(([node, fields]) => {
    // a child workflow's input is checked per edge, by the start chosen there (`children.ts`)
    if (context.graph.nodes.get(node)?.kind === ComponentKind.Workflow) return [];
    const scopes = context.dataflow.scopes.get(node);
    // past the scope guard the states are incomplete: `[flow.analysis-too-large]` says so instead
    if (scopes === undefined || scopes.isTooLarge) return [];
    return fields
      .filter((field) => field.history === undefined)
      .flatMap((field) => fieldViolation(context, node, field) ?? []);
  });
}
