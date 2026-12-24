import { ComponentKind } from "./records.js";
import type { ResolvedField } from "../analyse/fields.js";
import type { ValueWrite } from "../analyse/flow-graph.js";
import { slotOfField, slotOfWrite } from "../analyse/scope.js";
import { isFieldMap } from "../decorators/declaration.js";
import { Wrapper, type HistoryOf, type ListWrapper } from "../dto-wrappers.js";
import { trackValue } from "../metadata.js";
import type { RuntimeGraph, RuntimeNode } from "./graph-model.js";
import { RequiredInputMissingError } from "./hold-errors.js";
import { metadataOf } from "./scope-metadata.js";
import { hydratedValue } from "./shape-hydration.js";
import {
  valueIdOf,
  type OutdatedValueRecord,
  type ScopeRecords,
  type ScopeValueRecord,
  type VariantElement,
} from "./records.js";

/**
 * The path scope at run time (#270 → path scope, #271 S11): a node's outgoing edge writes each value
 * into its one slot (a write replaces the slot's value), and a node reads its `input` fields from
 * their slots, each value the DTO itself, tracked: its producer is read with `Metadata`. A
 * `historyOf(XDto)` field also reads the earlier versions of its slot from `outdatedValues` (#299
 * S56).
 */

/** What a node reads: the current values, and the outdated ones (for `historyOf`). */
export interface ScopeView {
  readonly scope: ScopeRecords;
  readonly outdatedValues: readonly OutdatedValueRecord[];
}

/** What a visit of a node gave: its value and, for a `oneOf`, the class it is. */
export interface NodeValue {
  readonly value: unknown;
  readonly variant?: string;
  /** A child workflow's value: the finish it ended at, by node id (`.onFinish(F, …)` picks by it, #1275b). */
  readonly finish?: string;
}

/** Where a visit writes: which node, which visit, what it read, and the scope it writes into. */
export interface WriteSite {
  readonly node: RuntimeNode;
  readonly visitNumber: number;
  readonly builtFrom: readonly string[];
  /** The scope before the write. */
  readonly scope: ScopeRecords;
}

/** The kind of a wrapper (`listOf`, `optional`, …); a class has none. */
const kindOf = (shape: ValueWrite["shape"]): unknown => (shape as { readonly kind?: unknown }).kind;

/** A map start's field values by their slot, so each field is found. */
function startFieldValue(node: RuntimeNode, write: ValueWrite, given: NodeValue): unknown {
  const { declaration } = node;
  if (declaration.kind !== ComponentKind.WorkflowStart) return given.value;
  const { input } = declaration.options;
  if (!isFieldMap(input)) return given.value;
  const slot = slotOfWrite(write);
  const field = Object.entries(input).find(([, shape]) => slotOfField(shape).slot === slot);
  const values = given.value as Readonly<Record<string, unknown>>;
  return field === undefined ? undefined : values[field[0]];
}

/** A typed slice (#1288b): the items of one class of a polymorphic list, in their order; `[]` when none. */
function sliceOf(items: unknown, shape: ValueWrite["shape"]): readonly unknown[] {
  const dto = kindOf(shape) === Wrapper.List ? (shape as ListWrapper).variants[0] : undefined;
  if (dto === undefined || !Array.isArray(items)) return [];
  return (items as readonly VariantElement[])
    .filter((item) => item.variant === dto.name)
    .map((item) => item.value);
}

/** The record one write puts into the scope; none for an absent `optional` value. */
function writeRecord(
  site: WriteSite,
  write: ValueWrite,
  writes: readonly ValueWrite[],
  given: NodeValue,
): ScopeValueRecord | undefined {
  const value =
    write.sliceOf === undefined
      ? startFieldValue(site.node, write, given)
      : sliceOf(given.value, write.shape);
  const isOptional = kindOf(write.shape) === Wrapper.Optional;
  if (isOptional && value === undefined) return undefined;
  const slot = slotOfWrite(write);
  const variant = typeof write.shape === "function" ? given.variant : undefined;
  return {
    valueId: valueIdOf(site.node.id, site.visitNumber, slot),
    slot,
    producer: site.node.id,
    ...(variant === undefined ? {} : { variant }),
    value,
    builtFrom: site.builtFrom,
  };
}

/** What an edge writes for a visit, by slot. */
export function recordsOfWrites(
  site: WriteSite,
  writes: readonly ValueWrite[],
  given: NodeValue,
): ScopeRecords {
  const records = writes.flatMap((write) => writeRecord(site, write, writes, given) ?? []);
  return Object.fromEntries(records.map((record) => [record.slot, record]));
}

/** A node's input as its handler or its model reads it: its fields (tracked DTOs), and what was read. */
export interface ReadInput {
  readonly fields: Readonly<Record<string, unknown>>;
  /** The `valueId`s read (the `builtFrom` of what the node writes). */
  readonly read: readonly string[];
}

/** One value of a slot as the DTO itself, with where it came from recorded (`Metadata`, #1274). */
function tracked(
  graph: RuntimeGraph,
  view: ScopeView,
  record: ScopeValueRecord,
  producer: string,
  value: unknown,
  index?: number,
): unknown {
  const meta = metadataOf(graph, view, record, producer, index);
  return trackValue(value, meta);
}

/** The earlier versions of a `historyOf` field's slot, oldest first, at most its `maxPrevious`. */
export function previousOf(
  field: ResolvedField,
  outdatedValues: readonly OutdatedValueRecord[],
): readonly OutdatedValueRecord[] {
  const maxPrevious = field.history?.maxPrevious;
  const versions = outdatedValues.filter((record) => record.slot === field.slot);
  // `slice(-n)` keeps the last n; with no bound every version stays
  return versions.slice(-(maxPrevious ?? versions.length));
}

function fieldValue(
  graph: RuntimeGraph,
  field: ResolvedField,
  record: ScopeValueRecord,
  view: ScopeView,
): unknown {
  const { outdatedValues } = view;
  // a value read back from the scope is an instance of its class (#1288)
  const read = (
    from: ScopeValueRecord,
    producer: string,
    value: unknown,
    variant?: string,
    index?: number,
  ) =>
    tracked(graph, view, from, producer, hydratedValue(graph, field.shape, value, variant), index);
  if (field.history !== undefined) {
    const history: HistoryOf<unknown> = {
      current: read(record, record.producer, record.value, record.variant),
      previous: previousOf(field, outdatedValues).map((version) =>
        read(version, version.producer, version.value, version.variant),
      ),
    };
    return history;
  }
  if (!field.isList || !Array.isArray(record.value)) {
    return read(record, record.producer, record.value, record.variant);
  }
  const isOneOf = record.slot.startsWith("list:oneOf(");
  return (record.value as readonly unknown[]).map((element, index) => {
    const producer = elementProducerOf(record, index);
    return isOneOf
      ? read(
          record,
          producer,
          (element as VariantElement).value,
          (element as VariantElement).variant,
          index,
        )
      : read(record, producer, element, undefined, index);
  });
}

/** Who gave one element of a list: its own producer when a join gathered several (#273). */
export const elementProducerOf = (record: ScopeValueRecord, index: number): string =>
  record.elementProducers?.[index] ?? record.producer;

/** Reads a node's fields from the scope; an absent `optional` field is `undefined`. */
export function readInput(
  graph: RuntimeGraph,
  node: Pick<RuntimeNode, "fields">,
  view: ScopeView,
): ReadInput {
  const fields: Record<string, unknown> = {};
  const read: string[] = [];
  for (const field of node.fields) {
    const record = view.scope[field.slot];
    if (record === undefined) continue;
    fields[field.name] = fieldValue(graph, field, record, view);
    read.push(record.valueId);
  }
  return { fields, read: [...new Set(read)].sort() };
}

/**
 * The nodes the analysis expected to write `slot`: the producers of a required field that has no value.
 * Read from the edges of the graph; none when no edge writes it (a start's own fields).
 */
export function expectedProducersOf(
  graph: Pick<RuntimeGraph, "nodes">,
  slot: ResolvedField["slot"],
): readonly string[] {
  const producers = new Set<string>();
  for (const node of graph.nodes.values()) {
    const { next, cases, routes, errors } = node.exits;
    const edges = [
      ...(next === undefined ? [] : [next]),
      ...cases.values(),
      ...routes.values(),
      ...errors,
    ];
    for (const edge of edges)
      if (edge.writes.some((write) => slotOfWrite(write) === slot)) producers.add(node.id);
  }
  return [...producers].sort();
}

/**
 * A required field without a value stops the visit before any of its code and any model call (#1458): the
 * analysis guarantees the slot is written when inside one version it is the program's, so a missing one is a
 * broken invariant — a deployment that continues an execution under a changed program, or a bug of the analyser —
 * and the step on wrong data is worse than no step. `RequiredInputMissingError` names the node, the field and the
 * producers the analysis expected, never a value; it is the reason to hold the execution.
 */
export function assertInputPresent(
  graph: Pick<RuntimeGraph, "nodes">,
  node: Pick<RuntimeNode, "fields"> & { readonly id?: string },
  view: ScopeView,
): void {
  for (const field of node.fields)
    if (field.isRequired && view.scope[field.slot] === undefined)
      throw new RequiredInputMissingError({
        node: node.id ?? "(unnamed)",
        field: field.name,
        producers: expectedProducersOf(graph, field.slot),
      });
}

/** Whether an output shape is a list (its value is an array). */
export const isListOutput = (shape: unknown): boolean =>
  typeof shape === "object" && shape !== null && "kind" in shape && shape.kind === Wrapper.List;
