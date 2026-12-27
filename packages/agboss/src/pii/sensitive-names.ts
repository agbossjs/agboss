import { componentOf } from "../components/metadata.js";
import { displayMask, fieldLabelOf, type FieldMask } from "../dto/redact.js";
import { fieldsOf } from "../dto/metadata.js";
import { FileDto } from "../dto/standard/file.js";
import type { DtoClass } from "../dto/types.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { recordDtosOf } from "./record-dtos.js";
import { namedIn, nameKeyOf } from "./spoken-names.js";
import { hasDroppedKey, HIDDEN_TEXT, MAX_LEVELS, readText } from "./text-reading.js";
import { isSameAction, PiiAction, type MaskingPiiAction } from "./actions.js";

/**
 * Sensitive fields hidden by their names (#1763), for a value whose class is not known: what an outbound call sends is
 * built by the project's code and rewritten by its policies, so it need not be, strictly, a value of any DTO. A field
 * that has the name of a `sensitive` one is hidden wherever it stands: more is hidden than declared, never less.
 */

/** What hides each sensitive field, by its name's key (`nameKeyOf`), and how a text is searched for the names. */
export interface SensitiveNames {
  readonly actions: ReadonlyMap<string, MaskingPiiAction>;
  readonly isNamedIn: (text: string) => boolean;
}

/** The DTOs of a workflow's tools: an agent's `@Tool` input and output. */
export const toolDtosOf = (graph: Pick<RuntimeGraph, "nodes">): readonly DtoClass[] =>
  [...graph.nodes.values()].flatMap(({ declaration }) => {
    if (declaration.kind !== ComponentKind.Agent) return [];
    // Stryker disable next-line ArrayDeclaration: equivalent — WeakMap.get returns undefined for any string primitive, so componentOf is undefined and flatMap emits []
    return (declaration.options.tools ?? []).flatMap((cls): readonly DtoClass[] => {
      const component = componentOf(cls);
      return component?.kind === "tool" ? [component.meta.input, component.meta.output] : [];
    });
  });

/** The same by their place, once per graph: what a record's tool calls are masked by. */
const toolDtosOfGraph = new WeakMap<object, ReadonlyMap<string, DtoClass>>();
export function toolDtoMapOf(graph: Pick<RuntimeGraph, "nodes">): ReadonlyMap<string, DtoClass> {
  const known = toolDtosOfGraph.get(graph);
  if (known !== undefined) return known;
  const dtos = new Map(toolDtosOf(graph).map((dto, at) => [String(at), dto] as const));
  toolDtosOfGraph.set(graph, dtos);
  return dtos;
}

/** What hides a name that two DTOs hide in two ways: the whole of it, so neither shows what the other keeps back. */
const strongerOf = (known: MaskingPiiAction | undefined, action: MaskingPiiAction) =>
  known === undefined || isSameAction(known, action) ? action : PiiAction.mask();

/** The names of the `sensitive` fields of `dtos` and of the DTOs nested in them; a file's own bytes are no such field. */
export function sensitiveNamesOf(dtos: Iterable<DtoClass>): SensitiveNames {
  const actions = new Map<string, MaskingPiiAction>();
  const spoken: string[] = [];
  const seen = new Set<DtoClass>([FileDto]);
  const visit = (dto: DtoClass): void => {
    if (seen.has(dto)) return;
    seen.add(dto);
    for (const { name, settings, element } of fieldsOf(dto)) {
      const action = settings.sensitive;
      if (action !== undefined) {
        spoken.push(name);
        actions.set(nameKeyOf(name), strongerOf(actions.get(nameKeyOf(name)), action));
      }
      if (element?.kind === "dto") visit(element.dto);
    }
  };
  for (const dto of dtos) visit(dto);
  return { actions, isNamedIn: namedIn(spoken) };
}

/** What a record's masks are found from: a workflow's graph and its contexts' classes. */
export interface RecordNamesDeps {
  readonly graph: Pick<RuntimeGraph, "nodes" | "dtos">;
  readonly contexts?: Pick<RuntimeContexts, "tenantContext" | "executionContext"> | undefined;
}

/** The names of each workflow, once per index of its DTOs and its contexts. */
const namesOfGraph = new WeakMap<object, WeakMap<object, SensitiveNames>>();
const NO_CONTEXTS = {};

/** The classes whose `sensitive` fields a workflow's records are searched for. */
export const recordNameDtosOf = ({ graph, contexts }: RecordNamesDeps): readonly DtoClass[] => [
  ...recordDtosOf(graph).values(),
  ...toolDtosOf(graph),
  ...(contexts === undefined ? [] : [contexts.tenantContext, contexts.executionContext]),
];

/** The sensitive names of a workflow: of its paths' DTOs, its A2A peers' contracts, its tools and its contexts. */
export function recordNamesOf({ graph, contexts }: RecordNamesDeps): SensitiveNames {
  const dtos = recordDtosOf(graph);
  const ofDtos = namesOfGraph.get(dtos) ?? new WeakMap<object, SensitiveNames>();
  namesOfGraph.set(dtos, ofDtos);
  const known = ofDtos.get(contexts ?? NO_CONTEXTS);
  if (known !== undefined) return known;
  const names = sensitiveNamesOf(recordNameDtosOf({ graph, contexts }));
  ofDtos.set(contexts ?? NO_CONTEXTS, names);
  return names;
}

export { HIDDEN_TEXT } from "./text-reading.js";

/** Whether a key is itself written in escapes once its text is read: it may be any name. */
const isEscapedKey = (key: string): boolean => /\\[ux]/iu.test(key);

/** A field that is no `sensitive` one but is kept as its summary (#1689), given its value with the sensitive fields below hidden. */
export type SummaryOf = (name: string) => ((shown: unknown) => unknown) | undefined;

const NO_SUMMARY: SummaryOf = () => undefined;

/** What a walk by names needs, and how many JSON texts it is inside of. */
interface NamesWalk {
  readonly names: SensitiveNames;
  readonly mask: FieldMask;
  readonly summaryOf: SummaryOf;
  readonly depth: number;
  /** How many objects and lists it is inside of, those of the texts around the one read now too. */
  readonly level: number;
}

function hiddenField(walk: NamesWalk, name: string, item: unknown): unknown {
  if (item === null || item === undefined) return item;
  const action = walk.names.actions.get(nameKeyOf(name));
  if (action !== undefined)
    return walk.mask(
      action,
      fieldLabelOf(name),
      typeof item === "string" ? item : JSON.stringify(item),
    );
  if (isEscapedKey(name)) return HIDDEN_TEXT;
  const summary = walk.summaryOf(nameKeyOf(name));
  // a summary tells nothing of a value a mask hides: it is made of what the display mask leaves
  return summary === undefined
    ? hiddenIn(walk, item)
    : summary(hiddenIn({ ...walk, mask: displayMask }, item));
}

function hiddenText(walk: NamesWalk, text: string): string {
  const read = readText(walk.names.isNamedIn, text, walk.depth);
  if (typeof read === "boolean") return read ? HIDDEN_TEXT : text;
  const shown = JSON.stringify(hiddenIn({ ...walk, depth: walk.depth + 1 }, read.value));
  // a text the walk changes nothing in keeps its own spelling, but not a value that parsing dropped
  const isWhole = shown === JSON.stringify(read.value) && !hasDroppedKey(text, read.value);
  return isWhole ? text : shown;
}

function hiddenIn(at: NamesWalk, value: unknown): unknown {
  if (typeof value === "string") return hiddenText(at, value);
  if (typeof value !== "object" || value === null) return value;
  if (at.level >= MAX_LEVELS) return HIDDEN_TEXT;
  const walk = { ...at, level: at.level + 1 };
  if (Array.isArray(value)) return value.map((item: unknown) => hiddenIn(walk, item));
  return Object.fromEntries(
    Object.entries(value).map(([name, item]: [string, unknown]) => [
      name,
      hiddenField(walk, name, item),
    ]),
  );
}

/**
 * `value` with every field that has one of `names` through `mask`, at every depth. No class is asked: a value that looks
 * like a DTO's may hold a field more anywhere below, so a match never decides whether a field is hidden (#1763). A text
 * that is JSON as a whole is read as data; any other that has such a name in it, and one nothing can be told of, is hidden
 * whole. A text that quotes a value without its field's name cannot be found by name: that is the PII policies' work.
 */
export const hiddenByName = (
  names: SensitiveNames,
  value: unknown,
  mask: FieldMask,
  summaryOf: SummaryOf = NO_SUMMARY,
): unknown =>
  names.actions.size === 0 && summaryOf === NO_SUMMARY
    ? value
    : hiddenIn({ names, mask, summaryOf, depth: 0, level: 0 }, value);

function textHoldsNamed(
  names: SensitiveNames,
  text: string,
  depth: number,
  level: number,
): boolean {
  const read = readText(names.isNamedIn, text, depth);
  if (typeof read === "boolean") return read;
  return hasDroppedKey(text, read.value) || isNamedIn(names, read.value, depth + 1, level);
}

function isNamedIn(names: SensitiveNames, value: unknown, depth: number, level = 0): boolean {
  if (typeof value === "string") return textHoldsNamed(names, value, depth, level);
  if (typeof value !== "object" || value === null) return false;
  if (level >= MAX_LEVELS) return true;
  if (Array.isArray(value))
    return value.some((item: unknown) => isNamedIn(names, item, depth, level + 1));
  return Object.entries(value).some(
    ([name, item]: [string, unknown]) =>
      item !== null &&
      item !== undefined &&
      (names.actions.has(nameKeyOf(name)) ||
        isEscapedKey(name) ||
        isNamedIn(names, item, depth, level + 1)),
  );
}

/** Whether `value` holds a field of `names` with a value, or a text that may hold one: what an error may quote. */
export const holdsNamed = (names: SensitiveNames, value: unknown): boolean =>
  names.actions.size > 0 && isNamedIn(names, value, 0);

/** What a record shows in place of an error's text that no mask can be trusted with. */
export const HIDDEN_ERROR_TEXT = "<hidden: it may quote a sensitive field>";
