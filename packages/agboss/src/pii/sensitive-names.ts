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
import { isSameAction, PiiAction, type MaskingPiiAction } from "./actions.js";

/**
 * Sensitive fields hidden by their names (#1763), for a value whose class is not known: what an outbound call sends is
 * built by the project's code and rewritten by its policies, so it need not be, strictly, a value of any DTO. A field
 * that has the name of a `sensitive` one is hidden wherever it stands: more is hidden than declared, never less.
 */

/** The form every name is kept and looked up under: a letter and its accent are one name however they are written. */
export const nameKeyOf = (name: string): string => name.normalize();

/** What hides each sensitive field, by the field's name (`nameKeyOf`). */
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

/** What hides a name that two DTOs hide in two ways: the whole of it, so neither shows what the other keeps back. */
const strongerOf = (known: MaskingPiiAction | undefined, action: MaskingPiiAction) =>
  known === undefined || isSameAction(known, action) ? action : PiiAction.mask();

/** The names of the `sensitive` fields of `dtos` and of the DTOs nested in them; a file's own bytes are no such field. */
export function sensitiveNamesOf(dtos: Iterable<DtoClass>): SensitiveNames {
  const names = new Map<string, MaskingPiiAction>();
  const seen = new Set<DtoClass>([FileDto]);
  const visit = (dto: DtoClass): void => {
    if (seen.has(dto)) return;
    seen.add(dto);
    for (const { name, settings, element } of fieldsOf(dto)) {
      const action = settings.sensitive;
      if (action !== undefined)
        names.set(nameKeyOf(name), strongerOf(names.get(nameKeyOf(name)), action));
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

/** What a text shows when it may hold a sensitive field and is not read as data: nothing of it. */
export const HIDDEN_TEXT = "<hidden: it may hold a sensitive field>";

/** The longest text that is read; a longer one is hidden whole. */
const MAX_TEXT_LENGTH = 1_048_576;

/** How many JSON texts, one inside the other, are read; one deeper is hidden whole. */
const MAX_NESTED_TEXTS = 8;

/** Whether `text` is written as JSON of an object, a list or a text. */
const isDataLike = (text: string): boolean => /^\s*["[{]/u.test(text);

/** `text` with its `\u0063` escapes, however many backslashes each has, as the letters they are: one pass. */
const unescaped = (text: string): string =>
  // a match starts a run of backslashes: a long run is read once
  text.replace(/(?<!\\)\\+u([\da-f]{4})/giu, (_, code: string) =>
    String.fromCharCode(parseInt(code, 16)),
  );

/** An escape that one pass leaves: an escaped escape, or one JSON does not have. */
const ESCAPE_LEFT = /\\(?:u\{|u[\da-f]{4}|x[\da-f]{2})/iu;

/** Whether nothing can be told of `text`: too long, too deep, or with escapes left. No name is looked for in it. */
const isUntold = (text: string, depth: number): boolean =>
  text.length > MAX_TEXT_LENGTH ||
  (depth >= MAX_NESTED_TEXTS && isDataLike(text)) ||
  ESCAPE_LEFT.test(unescaped(text));

/** Whether one of `names` occurs in `text`: as a key, in a sentence or inside another word. */
function namesOne(names: SensitiveNames, text: string): boolean {
  const plain = nameKeyOf(unescaped(text));
  return [...names.keys()].some((name) => plain.includes(name));
}

/** The object, list or text that `text` is the JSON of, as a whole. */
const dataIn = (text: string): { readonly value: unknown } | undefined =>
  isDataLike(text) ? parsedJson(text) : undefined;

/** A field that is no `sensitive` one but is kept as its summary (#1689), given its value with the sensitive fields below hidden. */
export type SummaryOf = (name: string) => ((shown: unknown) => unknown) | undefined;

const NO_SUMMARY: SummaryOf = () => undefined;

/** What a walk by names needs, and how many JSON texts it is inside of. */
interface NamesWalk {
  readonly names: SensitiveNames;
  readonly mask: FieldMask;
  readonly summaryOf: SummaryOf;
  readonly depth: number;
}

function hiddenField(walk: NamesWalk, name: string, item: unknown): unknown {
  if (item === null || item === undefined) return item;
  const action = walk.names.get(nameKeyOf(name));
  if (action !== undefined)
    return walk.mask(
      action,
      fieldLabelOf(name),
      typeof item === "string" ? item : JSON.stringify(item),
    );
  const summary = walk.summaryOf(nameKeyOf(name));
  // a summary tells nothing of a value a mask hides: it is made of what the display mask leaves
  return summary === undefined
    ? hiddenIn(walk, item)
    : summary(hiddenIn({ ...walk, mask: displayMask }, item));
}

function hiddenText(walk: NamesWalk, text: string): string {
  if (isUntold(text, walk.depth)) return walk.names.size === 0 ? text : HIDDEN_TEXT;
  const isNamed = namesOne(walk.names, text);
  const data = dataIn(text);
  if (data === undefined) return isNamed ? HIDDEN_TEXT : text;
  const shown = JSON.stringify(hiddenIn({ ...walk, depth: walk.depth + 1 }, data.value));
  // written again when a name is in it: of a key given twice parsing keeps the last, and the text holds both
  return isNamed || shown !== JSON.stringify(data.value) ? shown : text;
}

function hiddenIn(walk: NamesWalk, value: unknown): unknown {
  if (typeof value === "string") return hiddenText(walk, value);
  if (Array.isArray(value)) return value.map((item: unknown) => hiddenIn(walk, item));
  if (typeof value !== "object" || value === null) return value;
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
): unknown => hiddenIn({ names, mask, summaryOf, depth: 0 }, value);

function textHoldsNamed(names: SensitiveNames, text: string, depth: number): boolean {
  if (isUntold(text, depth) || namesOne(names, text)) return true;
  const data = dataIn(text);
  return data !== undefined && isNamedIn(names, data.value, depth + 1);
}

function isNamedIn(names: SensitiveNames, value: unknown, depth: number): boolean {
  if (typeof value === "string") return textHoldsNamed(names, value, depth);
  if (Array.isArray(value)) return value.some((item: unknown) => isNamedIn(names, item, depth));
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(
    ([name, item]: [string, unknown]) =>
      item !== null &&
      item !== undefined &&
      (names.has(nameKeyOf(name)) || isNamedIn(names, item, depth)),
  );
}

/** Whether `value` holds a field of `names` with a value, or a text that may hold one: what an error may quote. */
export const holdsNamed = (names: SensitiveNames, value: unknown): boolean =>
  names.size > 0 && isNamedIn(names, value, 0);

/** What a record shows in place of an error's text that no mask can be trusted with. */
export const HIDDEN_ERROR_TEXT = "<hidden: it may quote a sensitive field>";
