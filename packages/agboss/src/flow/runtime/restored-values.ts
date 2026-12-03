import { validate } from "../../dto/schema.js";
import type { DtoClass } from "../../dto/types.js";
import { Wrapper } from "../dto-wrappers.js";
import type { ResolvedField } from "../analyse/fields.js";
import type { RuntimeGraph } from "./graph-model.js";
import { RestoredValueInvalidError } from "./hold-errors.js";
import { classOfValue } from "./shape-hydration.js";
import type { ScopeRecords, ScopeValueRecord, VariantElement } from "./records.js";

/**
 * A value restored from a checkpoint written under another configuration (#1458, ADR-0040) is checked
 * against the DTO it is now read as, before any node reads it: inside one version the write validated it, a
 * deployment that changed a DTO did not. A value that no longer fits holds the execution
 * (`RestoredValueInvalidError`: the slot, the DTO and the failing fields by path — never a value). Never
 * repairs or defaults a value. Wave 1a covers the path scope the nodes read; the other channels are #1465's.
 */

/** The fields of a DTO validation error: their paths only. */
function pathsOf(error: unknown): readonly string[] {
  const issues: unknown = error instanceof Error ? Reflect.get(error, "issues") : undefined;
  if (!Array.isArray(issues)) return [];
  const paths = (issues as readonly unknown[]).flatMap((issue) => {
    const path: unknown =
      typeof issue === "object" && issue !== null ? Reflect.get(issue, "path") : undefined;
    return typeof path === "string" ? [path] : [];
  });
  return [...new Set(paths)];
}

/** One value checked as `dto`; a failure is the hold's error. */
function checked(dto: DtoClass, value: unknown, slot: string): void {
  try {
    validate(dto, value);
  } catch (error) {
    throw new RestoredValueInvalidError({ dto: dto.name, slot, fields: pathsOf(error) });
  }
}

/** A one-value slot checked as the class its shape and variant name. */
function checkedSingle(graph: RuntimeGraph, field: ResolvedField, record: ScopeValueRecord): void {
  const dto = classOfValue(graph, field.shape, record.variant);
  if (dto !== undefined) checked(dto, record.value, record.slot);
}

/** The class an element of a list slot is checked as: its variant's (`oneOf`), else the list's only class. */
function elementClassOf(
  graph: RuntimeGraph,
  field: ResolvedField,
  element: { readonly variant?: string },
  isOneOf: boolean,
): DtoClass | undefined {
  if (isOneOf) return classOfValue(graph, field.shape, element.variant);
  const { shape } = field;
  return typeof shape === "object" && shape.kind === Wrapper.List && shape.variants.length === 1
    ? shape.variants[0]
    : undefined;
}

/** The record's value(s) of `field` checked as the classes its shape and variants name. */
function checkedField(graph: RuntimeGraph, field: ResolvedField, record: ScopeValueRecord): void {
  if (record.value === undefined || record.value === null) return;
  if (field.history !== undefined || !field.isList || !Array.isArray(record.value)) {
    checkedSingle(graph, field, record);
    return;
  }
  const isOneOf = record.slot.startsWith("list:oneOf(");
  for (const item of record.value as readonly unknown[]) {
    const element = isOneOf ? (item as VariantElement) : { variant: undefined, value: item };
    const dto = elementClassOf(graph, field, element, isOneOf);
    if (dto !== undefined) checked(dto, element.value, record.slot);
  }
}

/**
 * Every path-scope value a node of the graph reads, checked against its DTO; the first that fails throws
 * `RestoredValueInvalidError`. A slot is checked once however many nodes read it.
 */
export function assertRestoredValuesFit(graph: RuntimeGraph, scope: ScopeRecords): void {
  const seen = new Set<string>();
  for (const node of graph.nodes.values()) {
    for (const field of node.fields) {
      const record = scope[field.slot];
      if (record === undefined || seen.has(field.slot)) continue;
      seen.add(field.slot);
      checkedField(graph, field, record);
    }
  }
}
