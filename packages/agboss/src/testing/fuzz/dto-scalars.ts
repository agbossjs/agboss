import { COUNTRY_CODES, CURRENCY_CODES, TIME_ZONES } from "../../dto/codes.js";
import { scalarSchemas } from "../../dto/formats.js";
import type { FieldSettings, ScalarKind } from "../../dto/types.js";
import { samplesOfPattern } from "./dto-regex.js";
import { keyOf, type FuzzRng } from "./fuzz-rng.js";

/**
 * The values of one plain field (#1623): the ones a model or a caller would typically send
 * (`nominal`) and the edges of its constraints (`boundary`), every one checked against the field's
 * own runtime schema before it is offered.
 */
export interface ScalarCandidates {
  readonly nominal: readonly unknown[];
  readonly boundary: readonly unknown[];
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789 ";
const KEY_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._:-";
const MAX_KEY = 200;
const TEXT_LONG = 256;
const TWO_DIGITS = 2;

const wordOf = (rng: FuzzRng, length: number, alphabet: string): string => {
  let out = "";
  for (let at = 0; at < length; at += 1) out += alphabet.charAt(rng.int(0, alphabet.length - 1));
  // a text field's edge spaces are data; a key's alphabet has none
  return out;
};

/** The distinct values of `values` that keep `kind`'s schema, order kept. */
function accepted(
  kind: ScalarKind,
  settings: FieldSettings,
  values: readonly unknown[],
): readonly unknown[] {
  const schema = scalarSchemas[kind](settings);
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = keyOf(value);
    if (seen.has(key) || !schema.safeParse(value).success) return false;
    seen.add(key);
    return true;
  });
}

/** The lengths a text field's bounds make interesting, smallest and largest first. */
function lengthsOf(min: number, max: number | undefined, nominal: number): readonly number[] {
  const top = max ?? Math.max(min, TEXT_LONG);
  return [...new Set([min, top, min + 1, top - 1, Math.min(Math.max(nominal, min), top)])].filter(
    (length) => length >= min && length <= top && length >= 0,
  );
}

/** A text field: by its pattern, else by lengths over an alphabet (a key's is its safe set). */
function textOf(
  kind: "text" | "key-text",
  settings: FieldSettings,
  rng: FuzzRng,
): ScalarCandidates {
  const isKey = kind === "key-text";
  const min = Math.max(settings.minLength ?? 0, isKey ? 1 : 0);
  const max = isKey ? Math.min(settings.maxLength ?? MAX_KEY, MAX_KEY) : settings.maxLength;
  if (settings.pattern !== undefined) {
    const samples = samplesOfPattern(settings.pattern, rng, { minLength: min, maxLength: max }, 8);
    const sorted = [...samples].sort((a, b) => a.length - b.length);
    const edges = [sorted[0], sorted[sorted.length - 1]].filter((s) => s !== undefined);
    return { nominal: samples, boundary: edges };
  }
  const alphabet = isKey ? KEY_ALPHABET : ALPHABET;
  const lengths = lengthsOf(min, max, 12);
  const made = lengths.map((length) => wordOf(rng, length, alphabet));
  const [first, ...rest] = made;
  return { nominal: first === undefined ? [] : [first], boundary: rest };
}

/** A whole number or a decimal within `min`/`max`. */
function numberOf(settings: FieldSettings, rng: FuzzRng, isInteger: boolean): ScalarCandidates {
  const lo = settings.min ?? -1000;
  const hi = settings.max ?? 1000;
  const roundTo = (value: number): number =>
    isInteger ? Math.round(value) : Math.round(value * 1000) / 1000;
  const normal = (value: number): number => (Object.is(value, -0) ? 0 : value);
  const inRange = (value: number): boolean => value >= lo && value <= hi;
  const edges = [lo, hi, 0, 1, -1, lo + 1, hi - 1, (lo + hi) / 2]
    .map((value) => normal(roundTo(value)))
    .filter(inRange);
  if (settings.min === undefined) edges.push(-2147483648);
  if (settings.max === undefined) edges.push(2147483647);
  const nominal = [normal(roundTo(rng.next() * (hi - lo) + lo))].filter(inRange);
  return { nominal, boundary: edges.filter(inRange) };
}

const pad = (value: number): string => String(value).padStart(TWO_DIGITS, "0");

/** A date `YYYY-MM-DD`. */
const dateOf = (rng: FuzzRng): string =>
  `${String(rng.int(1971, 2098))}-${pad(rng.int(1, 12))}-${pad(rng.int(1, 28))}`;

const sortedOf = (codes: ReadonlySet<string>): readonly string[] => [...codes].sort();

/** One of a sorted code list, plus its first and last as the edges. */
function codeOf(codes: ReadonlySet<string>, rng: FuzzRng): ScalarCandidates {
  const sorted = sortedOf(codes);
  return {
    nominal: [rng.pick(sorted)],
    boundary: [sorted[0], sorted[sorted.length - 1]].filter((code) => code !== undefined),
  };
}

/** A decimal text of at most `scale` digits after the point. */
function decimalTextOf(settings: FieldSettings, rng: FuzzRng): ScalarCandidates {
  const scale = settings.scale;
  const fraction = (digits: number): string =>
    digits === 0 ? "" : `.${wordOf(rng, digits, "0123456789")}`;
  const whole = String(rng.int(0, 99999));
  const full = scale ?? 2;
  const nominal = [`${whole}${fraction(Math.min(full, 2))}`];
  const boundary = ["0", "-0", "-1", `${whole}${fraction(full)}`, "9".repeat(18)];
  return { nominal, boundary: boundary.concat(full > 0 ? [`0${fraction(full)}`] : []) };
}

/** A phone number in E.164: a plus, 2 to 15 digits, the first not 0. */
function phoneOf(rng: FuzzRng): ScalarCandidates {
  const digits = (count: number): string =>
    `+${String(rng.int(1, 9))}${wordOf(rng, count - 1, "0123456789")}`;
  return { nominal: [digits(rng.int(8, 12))], boundary: [digits(2), digits(15)] };
}

type Maker = (settings: FieldSettings, rng: FuzzRng) => ScalarCandidates;

const hexOf = (rng: FuzzRng, count: number): string => wordOf(rng, count, "0123456789abcdef");
const lettersOf = (rng: FuzzRng): string => wordOf(rng, 8, "abcdefghijklmnopqrstuvwxyz");

/** The makers of the kinds with a fixed shape. */
const SHAPES: Readonly<Partial<Record<ScalarKind, Maker>>> = {
  flag: () => ({ nominal: [true], boundary: [false] }),
  email: (_, rng) => ({
    nominal: [`${lettersOf(rng)}@example.com`],
    boundary: ["a@b.co", `${lettersOf(rng)}+tag@sub.example.org`],
  }),
  url: (_, rng) => ({
    nominal: [`https://example.com/${lettersOf(rng)}`],
    boundary: ["http://localhost:3000", `https://${lettersOf(rng)}.example.org/a/b?c=d#e`],
  }),
  uuid: (_, rng) => ({
    nominal: [
      `${hexOf(rng, 8)}-${hexOf(rng, 4)}-4${hexOf(rng, 3)}-a${hexOf(rng, 3)}-${hexOf(rng, 12)}`,
    ],
    boundary: ["00000000-0000-0000-0000-000000000000"],
  }),
  date: (_, rng) => ({
    nominal: [dateOf(rng)],
    boundary: ["2024-02-29", "1970-01-01", "9999-12-31"],
  }),
  "date-time": (_, rng) => {
    const date = dateOf(rng);
    return {
      nominal: [`${date}T${pad(rng.int(0, 23))}:${pad(rng.int(0, 59))}:00Z`],
      boundary: [
        "2026-01-01T00:00:00Z",
        "2026-12-31T23:59:59.999Z",
        `${date}T12:30:00+05:30`,
        `${date}T12:00:00-12:00`,
      ],
    };
  },
  duration: () => ({
    nominal: ["PT1H30M"],
    boundary: ["PT0S", "P1D", "P1W", "P1Y2M3DT4H5M6S", "PT0.5S"],
  }),
  "decimal-string": decimalTextOf,
  "phone-number": (_, rng) => phoneOf(rng),
  "media-type": () => ({
    nominal: ["application/json"],
    boundary: ["text/plain", "image/svg+xml", "application/vnd.api+json", "a/b"],
  }),
  text: (settings, rng) => textOf("text", settings, rng),
  "key-text": (settings, rng) => textOf("key-text", settings, rng),
  integer: (settings, rng) => numberOf(settings, rng, true),
  decimal: (settings, rng) => numberOf(settings, rng, false),
  "currency-code": (_, rng) => codeOf(CURRENCY_CODES, rng),
  "country-code": (_, rng) => codeOf(COUNTRY_CODES, rng),
  "time-zone": (_, rng) => codeOf(TIME_ZONES, rng),
};

/** The candidates of one plain field. */
export function candidatesOfScalar(
  kind: ScalarKind,
  settings: FieldSettings,
  rng: FuzzRng,
): ScalarCandidates {
  const made = SHAPES[kind]?.(settings, rng) ?? { nominal: [], boundary: [] };
  return {
    nominal: accepted(kind, settings, made.nominal),
    boundary: accepted(kind, settings, made.boundary),
  };
}
