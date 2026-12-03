import { COUNTRY_CODES, CURRENCY_CODES, TIME_ZONES } from "../../dto/codes.js";
import type { ScalarKind } from "../../dto/types.js";
import type { FieldSurrogateInput } from "./field-types.js";
import { KIND_SURROGATES } from "./kind-surrogates.js";
import { patternValueOf } from "./pattern.js";
import type { SurrogateStream } from "./stream.js";

/** The values of the scalar kinds a field can be (#885), and the candidates for a text. */

type Maker = (input: FieldSurrogateInput, stream: SurrogateStream) => string;

const pad = (value: number, length: number): string => String(value).padStart(length, "0");
const CURRENCIES = [...CURRENCY_CODES].filter((code) => code !== "XXX");
const COUNTRIES = [...COUNTRY_CODES];
const ZONES = [...TIME_ZONES];
const MEDIA_TYPES = ["application/json", "text/plain", "image/png", "application/pdf"] as const;

/** A text of the field's label, padded to its minimum length and cut to its maximum. */
export function genericText(input: FieldSurrogateInput, stream: SurrogateStream): string {
  const { minLength, maxLength } = input.field.settings;
  const base = `${input.kindId}-${stream.hex(8)}`;
  const wanted = minLength ?? 0;
  const padded = base.length >= wanted ? base : `${base}${stream.hex(wanted - base.length)}`;
  return maxLength === undefined ? padded : padded.slice(0, Math.max(1, maxLength));
}

const ofKind =
  (id: string): Maker =>
  (input, stream) =>
    KIND_SURROGATES[id]?.(stream, input.kept) ?? genericText(input, stream);

const date = (stream: SurrogateStream, from: number, to: number): string =>
  `${String(stream.between(from, to))}-${pad(stream.between(1, 12), 2)}-${pad(stream.between(1, 28), 2)}`;

const MAKERS: Partial<Record<ScalarKind, Maker>> = {
  email: ofKind("email"),
  "phone-number": ofKind("phone"),
  url: (_input, stream) => `https://example.invalid/${stream.hex(8)}`,
  uuid: (_input, stream) =>
    `${stream.hex(8)}-${stream.hex(4)}-4${stream.hex(3)}-${stream.pick(["8", "9", "a", "b"])}${stream.hex(3)}-${stream.hex(12)}`,
  date: (_input, stream) => date(stream, 1950, 2025),
  "date-time": (_input, stream) =>
    `${date(stream, 2020, 2025)}T${pad(stream.between(0, 23), 2)}:${pad(stream.between(0, 59), 2)}:00Z`,
  duration: (_input, stream) => `PT${String(stream.between(1, 600))}M`,
  "decimal-string": (input, stream) => {
    const scale = input.field.settings.scale ?? 2;
    return `${String(stream.between(0, 9999))}${scale > 0 ? `.${stream.digits(scale)}` : ""}`;
  },
  "currency-code": (_input, stream) => stream.pick(CURRENCIES),
  "country-code": (_input, stream) => stream.pick(COUNTRIES),
  "media-type": (_input, stream) => stream.pick(MEDIA_TYPES),
  "time-zone": (_input, stream) => stream.pick(ZONES),
};

/** The candidates of a scalar kind, in the order they are tried: each is made from a stream, `undefined` when it cannot be. */
export function candidatesOf(
  kind: ScalarKind,
  input: FieldSurrogateInput,
): readonly ((stream: SurrogateStream) => string | undefined)[] {
  if (kind !== "text" && kind !== "key-text")
    return [(stream) => (MAKERS[kind] ?? genericText)(input, stream)];
  const { pattern, minLength, maxLength } = input.field.settings;
  const own = KIND_SURROGATES[input.kindId];
  return [
    ...(own === undefined ? [] : [(stream: SurrogateStream) => own(stream, input.kept)]),
    pattern === undefined
      ? (stream: SurrogateStream) => genericText(input, stream)
      : (stream: SurrogateStream) => patternValueOf(pattern, { minLength, maxLength }, stream),
  ];
}
