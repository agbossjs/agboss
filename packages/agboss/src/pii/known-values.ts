import { fieldLabelOf, type FieldMask } from "../dto/redact.js";
import { isWalkable, likeOriginal } from "../dto/plain.js";
import type { MaskingPiiAction } from "./actions.js";
import type { SensitiveNames } from "./sensitive-names.js";
import { nameKeyOf } from "./spoken-names.js";
import { dataIn, HIDDEN_TEXT, MAX_LEVELS } from "./text-reading.js";

/**
 * The values of `sensitive` fields that are at hand (#1763): a card number the run holds under its field's name is hidden
 * in every other text kept beside it — a gateway's refusal, a note — where nothing names it.
 */

/** One value of a sensitive field, as a text would quote it. */
interface KnownValue {
  readonly text: string;
  readonly label: string;
  readonly action: MaskingPiiAction;
}

/** Hides every known value in the texts and numbers of a value; keys, and a value that holds none, stay as they are. */
export type HideKnown = (mask: FieldMask, value: unknown) => unknown;

/** The shortest value looked for: a shorter one stands in too many texts, and hiding it would tell what it is. */
const MIN_LENGTH = 3;

/** From this length on a value is found inside a longer word too. */
const LONG = 8;

const childrenOf = (value: unknown): readonly (readonly [string | undefined, unknown])[] => {
  if (Array.isArray(value)) return value.map((item: unknown) => [undefined, item] as const);
  return typeof value === "object" && value !== null ? Object.entries(value) : [];
};

type Field = Pick<KnownValue, "label" | "action">;

/** The sensitive field a value's member `name` is; none for a list's item and for any other name. */
function fieldOf(names: SensitiveNames, name: string | undefined): Field | undefined {
  if (name === undefined) return undefined;
  const action = names.actions.get(nameKeyOf(name));
  return action && { label: fieldLabelOf(name), action };
}

/** How a text would quote `item`; `undefined` for what is no text or number, and for one too short to look for. */
function quotedTextOf(item: unknown): string | undefined {
  if (typeof item !== "string" && typeof item !== "number") return undefined;
  const text = String(item).trim();
  return text.length < MIN_LENGTH ? undefined : text;
}

/** The values under the sensitive names in `value`, at every depth, in its JSON texts too. */
function valuesIn(names: SensitiveNames, value: unknown): ReadonlyMap<string, KnownValue> {
  const found = new Map<string, KnownValue>();
  const visit = (item: unknown, field: Field | undefined, level: number): void => {
    if (level > MAX_LEVELS) return;
    const text = quotedTextOf(item);
    if (field !== undefined && text !== undefined) found.set(text, { text, ...field });
    const read = typeof item === "string" ? dataIn(item)?.value : item;
    for (const [name, child] of childrenOf(read))
      visit(child, field ?? fieldOf(names, name), level + 1);
  };
  visit(value, undefined, 0);
  return found;
}

const quoted = (text: string): string => text.replace(/[$()*+./?[\\\]^{|}]/gu, String.raw`\$&`);

/** What finds `text`: a short one as a whole word only. */
const patternOf = (text: string): string =>
  text.length < LONG ? String.raw`(?<![\p{L}\p{N}])${quoted(text)}(?![\p{L}\p{N}])` : quoted(text);

/** What hides the values `value` holds under `names`, wherever a text of the same record quotes one. */
export function knownValuesOf(names: SensitiveNames, value: unknown): HideKnown {
  const known = new Map<string, KnownValue>();
  for (const [text, one] of names.actions.size === 0 ? [] : valuesIn(names, value)) {
    known.set(text, one);
    // as a JSON text quotes it
    known.set(JSON.stringify(text).slice(1, -1), one);
  }
  if (known.size === 0) return (_, shown) => shown;
  const texts = [...known.keys()].sort((a, b) => b.length - a.length);
  const all = new RegExp(texts.map(patternOf).join("|"), "gu");
  return (mask, shown) => hiddenKnown({ known, all, mask }, shown, 0);
}

interface KnownWalk {
  readonly known: ReadonlyMap<string, KnownValue>;
  readonly all: RegExp;
  readonly mask: FieldMask;
}

const hiddenText = ({ known, all, mask }: KnownWalk, text: string): string =>
  text.replace(all, (found) => {
    const one = known.get(found);
    // `all` matches exact literal keys of `known` (case-sensitive), so `one` is always defined
    return one === undefined ? HIDDEN_TEXT : mask(one.action, one.label, one.text);
  });

function hiddenKnown(walk: KnownWalk, value: unknown, level: number): unknown {
  if (typeof value === "string") return hiddenText(walk, value);
  if (typeof value === "number") {
    const shown = hiddenText(walk, String(value));
    return shown === String(value) ? value : shown;
  }
  const isList = Array.isArray(value);
  if (!isList && !isWalkable(value)) return value;
  if (level >= MAX_LEVELS) return HIDDEN_TEXT;
  if (isList) return value.map((item: unknown) => hiddenKnown(walk, item, level + 1));
  const shown = Object.entries(value).map(([name, item]) => [
    name,
    hiddenKnown(walk, item, level + 1),
  ]);
  return likeOriginal(value, Object.fromEntries(shown) as object);
}
