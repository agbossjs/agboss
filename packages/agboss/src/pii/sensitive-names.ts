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
import { namedIn, nameKeyOf } from "./spoken-names.js";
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

/** The object, list or text that `text` is the JSON of, as a whole. */
const dataIn = (text: string): { readonly value: unknown } | undefined =>
  isDataLike(text) ? parsedJson(text) : undefined;

/** How many keys `value` has, at every depth. */
function keysIn(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const items: readonly unknown[] = Object.values(value);
  const own = Array.isArray(value) ? 0 : items.length;
  return items.reduce<number>((sum, item) => sum + keysIn(item), own);
}

/** Whether parsing the JSON `text` to `value` dropped a key given twice, whose first value no walk over `value` sees. */
function hasDroppedKey(text: string, value: unknown): boolean {
  // each text of the JSON in turn, a key with the colon after it
  const texts = text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?/gu);
  return [...texts].filter(([, colon]) => colon !== undefined).length !== keysIn(value);
}

/**
 * What a text that is no JSON is not read with, judged as it is written: an escape whose backslash is escaped, the
 * escapes of other languages (`\u{63}`, `\U00000063`), and one that writes a character an escape or a common name is made of.
 */
const isEscapedTwice = (text: string): boolean =>
  /\\\\(?:u[\da-f]{4}|x[\da-f]{2})|\\u\{|\\U[\dA-F]{8}/iu.test(text);
const ESCAPE = /\\(?:u([\da-f]{4})|x([\da-f]{2}))/giu;
const charOf = (long: string | undefined, short: string | undefined): string =>
  String.fromCharCode(parseInt(long ?? short ?? "", 16));

/**
 * Whether a text that is no JSON may have one of `names` in it: as a key or in a sentence, in any spelling (`namedIn`).
 *
 * One pass of decoding is enough: an escape is a backslash, `u` or `x`, hexadecimal digits and, in some languages, a brace. A
 * text where an escape writes any of these, or has an escaped backslash, is given up before anything is decoded, so what
 * the pass decodes is no part of another escape and leaves none.
 */
function mayName(names: SensitiveNames, text: string): boolean {
  if (isEscapedTwice(text)) return true;
  const written = [...text.matchAll(ESCAPE)].map(([, long, short]) => charOf(long, short));
  if (written.some((char) => /[\w\\{}-]/u.test(char))) return true;
  return names.isNamedIn(
    text.replace(ESCAPE, (_, long?: string, short?: string) => charOf(long, short)),
  );
}

/** What a text is: data, read; `true` when it may hold a sensitive field and is not read; `false` when it holds none. */
function readText(
  names: SensitiveNames,
  text: string,
  depth: number,
): { readonly value: unknown } | boolean {
  if (text.length > MAX_TEXT_LENGTH || (depth >= MAX_NESTED_TEXTS && isDataLike(text))) return true;
  return dataIn(text) ?? mayName(names, text);
}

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
  const read = readText(walk.names, text, walk.depth);
  if (typeof read === "boolean") return read ? HIDDEN_TEXT : text;
  const shown = JSON.stringify(hiddenIn({ ...walk, depth: walk.depth + 1 }, read.value));
  // a text the walk changes nothing in keeps its own spelling, but not a value that parsing dropped
  const isWhole = shown === JSON.stringify(read.value) && !hasDroppedKey(text, read.value);
  return isWhole ? text : shown;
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
): unknown =>
  names.actions.size === 0 && summaryOf === NO_SUMMARY
    ? value
    : hiddenIn({ names, mask, summaryOf, depth: 0 }, value);

function textHoldsNamed(names: SensitiveNames, text: string, depth: number): boolean {
  const read = readText(names, text, depth);
  if (typeof read === "boolean") return read;
  return hasDroppedKey(text, read.value) || isNamedIn(names, read.value, depth + 1);
}

function isNamedIn(names: SensitiveNames, value: unknown, depth: number): boolean {
  if (typeof value === "string") return textHoldsNamed(names, value, depth);
  if (Array.isArray(value)) return value.some((item: unknown) => isNamedIn(names, item, depth));
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(
    ([name, item]: [string, unknown]) =>
      item !== null &&
      item !== undefined &&
      (names.actions.has(nameKeyOf(name)) || isEscapedKey(name) || isNamedIn(names, item, depth)),
  );
}

/** Whether `value` holds a field of `names` with a value, or a text that may hold one: what an error may quote. */
export const holdsNamed = (names: SensitiveNames, value: unknown): boolean =>
  names.actions.size > 0 && isNamedIn(names, value, 0);

/** What a record shows in place of an error's text that no mask can be trusted with. */
export const HIDDEN_ERROR_TEXT = "<hidden: it may quote a sensitive field>";
