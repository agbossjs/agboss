import { componentOf } from "../components/metadata.js";
import { displayMask, fieldLabelOf, type FieldMask } from "../dto/redact.js";
import { fieldsOf } from "../dto/metadata.js";
import { FileDto } from "../dto/standard/file.js";
import type { DtoClass } from "../dto/types.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { parsedJson } from "./parsed-json.js";
import { recordDtosOf } from "./record-dtos.js";
import { PiiActionKind, type MaskingPiiAction } from "./actions.js";

/**
 * Sensitive fields hidden by their names (#1763), for a value whose class is not known: what an outbound call sends is
 * built by the project's code and rewritten by its policies, so it need not be, strictly, a value of any DTO. A field
 * that has the name of a `sensitive` one is hidden wherever it stands: more is hidden than declared, never less.
 */

/** What hides each sensitive field, by the field's name. */
export type SensitiveNames = ReadonlyMap<string, MaskingPiiAction>;

/** The DTOs of a workflow's tools: an agent's `@Tool` input and output. */
export const toolDtosOf = (graph: Pick<RuntimeGraph, "nodes">): readonly DtoClass[] =>
  [...graph.nodes.values()].flatMap(({ declaration }) => {
    if (declaration.kind !== ComponentKind.Agent) return [];
    return (declaration.options.tools ?? []).flatMap((cls): readonly DtoClass[] => {
      const component = componentOf(cls);
      return component?.kind === "tool" ? [component.meta.input, component.meta.output] : [];
    });
  });

/** How much of a value an action hides: of two DTOs' actions for one name the stronger holds. */
const STRENGTH: Readonly<Record<MaskingPiiAction["kind"], number>> = {
  [PiiActionKind.MaskPart]: 0,
  [PiiActionKind.Tokenize]: 1,
  [PiiActionKind.Mask]: 2,
};

/** The names of the `sensitive` fields of `dtos` and of the DTOs nested in them; a file's own bytes are no such field. */
export function sensitiveNamesOf(dtos: Iterable<DtoClass>): SensitiveNames {
  const names = new Map<string, MaskingPiiAction>();
  const seen = new Set<DtoClass>([FileDto]);
  const visit = (dto: DtoClass): void => {
    if (seen.has(dto)) return;
    seen.add(dto);
    for (const { name, settings, element } of fieldsOf(dto)) {
      const action = settings.sensitive;
      const known = names.get(name);
      if (
        action !== undefined &&
        (known === undefined || STRENGTH[action.kind] > STRENGTH[known.kind])
      )
        names.set(name, action);
      if (element?.kind === "dto") visit(element.dto);
    }
  };
  for (const dto of dtos) visit(dto);
  return names;
}

/** What a record's masks are found from: a workflow's graph and its contexts' classes. */
export interface RecordNamesDeps {
  readonly graph: Pick<RuntimeGraph, "nodes" | "dtos">;
  readonly contexts?: Pick<RuntimeContexts, "tenantContext" | "executionContext"> | undefined;
}

/** The names of each workflow, once per index of its DTOs and its contexts. */
const namesOfGraph = new WeakMap<object, WeakMap<object, SensitiveNames>>();
const NO_CONTEXTS = {};

/** The sensitive names of a workflow: of its paths' DTOs, its A2A peers' contracts, its tools and its contexts. */
export function recordNamesOf({ graph, contexts }: RecordNamesDeps): SensitiveNames {
  const dtos = recordDtosOf(graph);
  const ofDtos = namesOfGraph.get(dtos) ?? new WeakMap<object, SensitiveNames>();
  namesOfGraph.set(dtos, ofDtos);
  const known = ofDtos.get(contexts ?? NO_CONTEXTS);
  if (known !== undefined) return known;
  const ofContexts: readonly DtoClass[] =
    contexts === undefined ? [] : [contexts.tenantContext, contexts.executionContext];
  const names = sensitiveNamesOf([...dtos.values(), ...toolDtosOf(graph), ...ofContexts]);
  ofDtos.set(contexts ?? NO_CONTEXTS, names);
  return names;
}

/** What a text that is data by its look and cannot be read shows when it names such a field: nothing of it. */
export const UNREADABLE_DATA = "<hidden: it may hold a sensitive field>";

/** What a text is: data it holds as JSON, data that cannot be read (cut, not JSON) or no data at all. */
function dataIn(text: string): { readonly value: unknown } | "unreadable" | undefined {
  if (!/^\s*[[{]/u.test(text)) return undefined;
  return parsedJson(text) ?? "unreadable";
}

/** Whether `text` has one of `names` as a key, escaped or not. */
const namesAKey = (names: SensitiveNames, text: string): boolean =>
  [...text.matchAll(/(\w+)\\*"\s*:/gu)].some(([, name]) => names.has(name ?? ""));

/** A field that is no `sensitive` one but is kept as its summary (#1689), given its value with the sensitive fields below hidden. */
export type SummaryOf = (name: string) => ((shown: unknown) => unknown) | undefined;

const NO_SUMMARY: SummaryOf = () => undefined;

function hiddenField(
  [name, item]: readonly [string, unknown],
  names: SensitiveNames,
  mask: FieldMask,
  summaryOf: SummaryOf,
): unknown {
  if (item === null || item === undefined) return item;
  const action = names.get(name);
  if (action !== undefined)
    return mask(action, fieldLabelOf(name), typeof item === "string" ? item : JSON.stringify(item));
  const summary = summaryOf(name);
  if (summary === undefined) return hiddenByName(names, item, mask, summaryOf);
  // a summary tells nothing of a value a mask hides: it is made of what the display mask leaves
  return summary(hiddenByName(names, item, displayMask, summaryOf));
}

/**
 * `value` with every field that has one of `names` through `mask`, at every depth and in every JSON text inside it. No
 * class is asked: a value that looks like a DTO's may hold a field more anywhere below, so a match never decides whether
 * a field is hidden (#1763).
 */
export function hiddenByName(
  names: SensitiveNames,
  value: unknown,
  mask: FieldMask,
  summaryOf: SummaryOf = NO_SUMMARY,
): unknown {
  if (typeof value === "string") {
    const data = dataIn(value);
    if (data === undefined || !holdsNamed(names, value)) return value;
    if (data === "unreadable") return UNREADABLE_DATA;
    return JSON.stringify(hiddenByName(names, data.value, mask, summaryOf));
  }
  if (Array.isArray(value))
    return value.map((item: unknown) => hiddenByName(names, item, mask, summaryOf));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map((entry: [string, unknown]) => [
      entry[0],
      hiddenField(entry, names, mask, summaryOf),
    ]),
  );
}

/** Whether `value` holds, at any depth and in any JSON text inside it, a field of `names`: what a text about it may quote. */
export function holdsNamed(names: SensitiveNames, value: unknown): boolean {
  if (typeof value === "string") {
    const data = dataIn(value);
    if (data === undefined) return false;
    return data === "unreadable" ? namesAKey(names, value) : holdsNamed(names, data.value);
  }
  if (Array.isArray(value)) return value.some((item: unknown) => holdsNamed(names, item));
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(
    ([name, item]: [string, unknown]) => names.has(name) || holdsNamed(names, item),
  );
}

/** What a record shows in place of an error's text that no mask can be trusted with. */
export const HIDDEN_ERROR_TEXT = "<hidden: it may quote a sensitive field>";
