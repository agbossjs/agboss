import { COUNTRY_CODES, CURRENCY_CODES, TIME_ZONES } from "../../dto/codes.js";
import { scalarSchemas } from "../../dto/formats.js";
import type { FieldSettings, ScalarKind } from "../../dto/types.js";
import { numberValues, textValues, wordOf } from "./dto-text.js";
import type { FuzzRng } from "./fuzz-rng.js";

/**
 * The values of one plain field (#1623): the one a model or a caller would typically send first,
 * then the edges of its kind and its limits — each kept only when the field's own runtime schema
 * accepts it.
 */

const DIGITS = "0123456789";
const LETTERS = "abcdefghijklmnopqrstuvwxyz";

const pad = (value: number): string => String(value).padStart(2, "0");
const hexOf = (rng: FuzzRng, count: number): string => wordOf(rng, count, "0123456789abcdef");
const lettersOf = (rng: FuzzRng): string => wordOf(rng, 8, LETTERS);

/** A date `YYYY-MM-DD`. */
const dateOf = (rng: FuzzRng): string =>
  `${String(rng.int(1971, 2098))}-${pad(rng.int(1, 12))}-${pad(rng.int(1, 28))}`;

/** One of a code list, then its first and its last (the lists are kept sorted). */
function codeValues(codes: ReadonlySet<string>, rng: FuzzRng): unknown[] {
  const listed = [...codes];
  return [rng.pick(listed), listed[0], listed.at(-1)];
}

/** A decimal text: a typical one, then zero, its signs, one at its scale, a long one. */
function decimalTextValues(settings: FieldSettings, rng: FuzzRng): unknown[] {
  const scale = settings.scale ?? 2;
  const fraction = (digits: number): string => `.${wordOf(rng, digits, DIGITS)}`;
  const whole = String(rng.int(0, 99999));
  return [
    `${whole}${fraction(Math.min(scale, 2))}`,
    "0",
    "-0",
    "-1",
    `${whole}${fraction(scale)}`,
    `0${fraction(scale)}`,
    "9".repeat(18),
  ];
}

/** A phone number in E.164: a plus, then 2 to 15 digits, the first not 0. */
function phoneValues(rng: FuzzRng): unknown[] {
  const digits = (count: number): string =>
    `+${String(rng.int(1, 9))}${wordOf(rng, count - 1, DIGITS)}`;
  return [digits(rng.int(8, 12)), digits(2), digits(15)];
}

/** A date-time with an offset: a typical one, then the year's edges and odd offsets. */
function dateTimeValues(rng: FuzzRng): unknown[] {
  const date = dateOf(rng);
  return [
    `${date}T${pad(rng.int(0, 23))}:${pad(rng.int(0, 59))}:00Z`,
    "2026-01-01T00:00:00Z",
    "2026-12-31T23:59:59.999Z",
    `${date}T12:30:00+05:30`,
    `${date}T12:00:00-12:00`,
  ];
}

type Maker = (settings: FieldSettings, rng: FuzzRng) => unknown[];

/** The values of each kind, the typical one first. */
const MAKERS: Readonly<Record<ScalarKind, Maker>> = {
  text: (settings, rng) => textValues(settings, rng, false),
  "key-text": (settings, rng) => textValues(settings, rng, true),
  integer: (settings, rng) => numberValues(settings, rng, true),
  decimal: (settings, rng) => numberValues(settings, rng, false),
  flag: () => [true, false],
  email: (_, rng) => [
    `${lettersOf(rng)}@example.com`,
    "a@b.co",
    `${lettersOf(rng)}+tag@sub.example.org`,
  ],
  url: (_, rng) => [
    `https://example.com/${lettersOf(rng)}`,
    "http://localhost:3000",
    `https://${lettersOf(rng)}.example.org/a/b?c=d#e`,
  ],
  uuid: (_, rng) => [
    `${hexOf(rng, 8)}-${hexOf(rng, 4)}-4${hexOf(rng, 3)}-a${hexOf(rng, 3)}-${hexOf(rng, 12)}`,
    "00000000-0000-0000-0000-000000000000",
  ],
  date: (_, rng) => [dateOf(rng), "2024-02-29", "1970-01-01", "9999-12-31"],
  "date-time": (_, rng) => dateTimeValues(rng),
  duration: () => ["PT1H30M", "PT0S", "P1D", "P1W", "P1Y2M3DT4H5M6S", "PT0.5S"],
  "decimal-string": decimalTextValues,
  "currency-code": (_, rng) => codeValues(CURRENCY_CODES, rng),
  "country-code": (_, rng) => codeValues(COUNTRY_CODES, rng),
  "phone-number": (_, rng) => phoneValues(rng),
  "media-type": () => [
    "application/json",
    "text/plain",
    "image/svg+xml",
    "application/vnd.api+json",
    "a/b",
  ],
  "time-zone": (_, rng) => codeValues(TIME_ZONES, rng),
};

/** The values of one plain field, the typical one first, each one its schema accepts. */
export function valuesOfScalar(kind: ScalarKind, settings: FieldSettings, rng: FuzzRng): unknown[] {
  const schema = scalarSchemas[kind](settings);
  return MAKERS[kind](settings, rng).filter((value) => schema.safeParse(value).success);
}
