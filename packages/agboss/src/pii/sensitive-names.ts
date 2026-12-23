import { componentOf } from "../components/metadata.js";
import { displayMask, fieldLabelOf, type FieldMask } from "../dto/redact.js";
import { fieldsOf } from "../dto/metadata.js";
import { FileDto } from "../dto/standard/file.js";
import type { DtoClass } from "../dto/types.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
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

/** What else a walk by names knows of the value (#1763). */
export interface KnownParts {
  /** An object whose class is known, as that class shows it; `undefined`: not known, hidden by names. */
  readonly asKnown?: (part: object) => { readonly shown: unknown } | undefined;
  /** A field that is no `sensitive` one but is kept as its summary (#1689), given its value with the sensitive fields below hidden. */
  readonly summaryOf?: (name: string) => ((shown: unknown) => unknown) | undefined;
}

/** One field of an object whose class is not known. */
function hiddenField(
  [name, item]: readonly [string, unknown],
  names: SensitiveNames,
  mask: FieldMask,
  known: KnownParts,
): unknown {
  if (item === null || item === undefined) return item;
  const action = names.get(name);
  if (action !== undefined)
    return mask(action, fieldLabelOf(name), typeof item === "string" ? item : JSON.stringify(item));
  const summary = known.summaryOf?.(name);
  if (summary === undefined) return hiddenByName(names, item, mask, known);
  // a summary tells nothing of a value a mask hides: it is made of what the display mask leaves
  return summary(hiddenByName(names, item, displayMask, known));
}

/** `value` with every field that has one of `names`, at any depth, through `mask`. */
export function hiddenByName(
  names: SensitiveNames,
  value: unknown,
  mask: FieldMask,
  known: KnownParts = {},
): unknown {
  if (Array.isArray(value))
    return value.map((item: unknown) => hiddenByName(names, item, mask, known));
  if (typeof value !== "object" || value === null) return value;
  const own = known.asKnown?.(value);
  if (own !== undefined) return own.shown;
  return Object.fromEntries(
    Object.entries(value).map((entry: [string, unknown]) => [
      entry[0],
      hiddenField(entry, names, mask, known),
    ]),
  );
}

/** Whether `value` holds, at any depth, a field that has one of `names`: what a text about it may quote. */
export function holdsNamed(names: Pick<SensitiveNames, "has">, value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item: unknown) => holdsNamed(names, item));
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(
    ([name, item]: [string, unknown]) => names.has(name) || holdsNamed(names, item),
  );
}

/** What a record shows in place of an error's text that no mask can be trusted with. */
export const HIDDEN_ERROR_TEXT = "<hidden: it may quote a sensitive field>";
