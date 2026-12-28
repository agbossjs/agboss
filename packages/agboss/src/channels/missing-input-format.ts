import type { DtoClass, ElementSpec, FieldKind, FieldSpec } from "../dto/types.js";
import { fieldsOf } from "../dto/metadata.js";
import type { InputFieldShape } from "../flow/decorators/declaration.js";
import { Wrapper } from "../flow/dto-wrappers.js";

/**
 * What a person is told about the answer to a missing input's ask: what each field means, from its DTO's prompts, and
 * how to write the reply. Made of the code's names only, never of a value.
 */

/** A missing field of the node: its name and its live shape. */
export interface MissingInputField {
  readonly name: string;
  readonly shape: InputFieldShape;
}

/** The one plain value an ask waits for, when it waits for one: the field of the node and its DTO's only field. */
export interface ScalarAnswer {
  readonly field: string;
  readonly spec: FieldSpec;
}

/** The DTOs a shape's value is made of (several for a polymorphic list), and whether it is a list of them. */
export function dtosOf(shape: InputFieldShape): {
  readonly dtos: readonly DtoClass[];
  readonly isList: boolean;
} {
  if (typeof shape === "function") return { dtos: [shape], isList: false };
  switch (shape.kind) {
    case Wrapper.History:
      return { dtos: [shape.dto], isList: false };
    case Wrapper.Optional:
      return dtosOf(shape.inner);
    default:
      return { dtos: shape.variants, isList: true };
  }
}

const NOT_SCALAR: ReadonlySet<FieldKind> = new Set<FieldKind>(["list-of", "nested"]);

/**
 * The plain value that answers the whole ask: one missing field, whose DTO has one field, itself a plain value. Anything
 * else is answered with a JSON object, so no part of a reply is ever guessed.
 */
export function scalarAnswerOf(fields: readonly MissingInputField[]): ScalarAnswer | undefined {
  const [field, ...others] = fields;
  if (field === undefined || others.length > 0) return undefined;
  const { dtos, isList } = dtosOf(field.shape);
  const [dto] = dtos;
  if (
    isList ||
    // Stryker disable next-line ConditionalExpression: dtosOf always returns a 1-element array when isList is false
    dto === undefined
  )
    return undefined;
  const [spec, ...more] = fieldsOf(dto);
  if (spec === undefined || more.length > 0 || NOT_SCALAR.has(spec.kind)) return undefined;
  return { field: field.name, spec };
}

/** A plain value as a person is told it. */
export const kindText = (kind: FieldKind): string => {
  switch (kind) {
    case "integer":
      return "<whole number>";
    case "decimal":
      return "<number>";
    case "flag":
      return "true or false";
    default:
      return `<${kind}>`;
  }
};

const choicesText = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(" or ");

function elementText(element: ElementSpec | undefined): string {
  if (element === undefined) return "<value>";
  if (element.kind === "enum") return choicesText(element.values);
  return element.kind === "dto" ? dtoText(element.dto) : kindText(element.scalar);
}

function valueText(spec: FieldSpec): string {
  switch (spec.kind) {
    case "one-of":
      return choicesText(spec.settings.values ?? []);
    case "nested":
      return elementText(spec.element);
    case "list-of":
      return `[${elementText(spec.element)}]`;
    default:
      return kindText(spec.kind);
  }
}

/** A DTO as the JSON object a person writes; a field that may be left out says so. */
const dtoText = (dto: DtoClass): string =>
  `{${fieldsOf(dto)
    .map((spec) => {
      const canSkip = spec.optional || spec.settings.default !== undefined;
      return `${JSON.stringify(spec.name)}${canSkip ? " (optional)" : ""}: ${valueText(spec)}`;
    })
    .join(", ")}}`;

function shapeText(shape: InputFieldShape): string {
  const { dtos, isList } = dtosOf(shape);
  const text = dtos.map(dtoText).join(" or ");
  return isList ? `[${text}]` : text;
}

/**
 * The kinds whose value may be somebody's word: "wait" is a text, `NO` a country, `n/a` a media type, `stop:` a URL. The person says
 * that it is the value: `field: value`. Every other kind is a number, a choice or a format that no sentence fits.
 */
const SAID: ReadonlySet<FieldKind> = new Set<FieldKind>([
  "text",
  "key-text",
  "url",
  "country-code",
  "currency-code",
  "media-type",
]);

/** Whether the value is answered as `field: value`. */
export const isSaidByName = ({ kind }: FieldSpec): boolean => SAID.has(kind);

/** One that ends in `?` or `!` is asked about, or shouted at. */
const WEB_ADDRESS = /^https?:\/\/\S*[^\s?!]$/iu;

/** Whether the pattern describes the text from its first character to its last, however its author anchored it. */
const coversAll = ({ source, flags }: RegExp, text: string): boolean =>
  new RegExp(`^(?:${source})$`, flags.replace(/[gmy]/gu, "")).test(text);

/**
 * Whether a text with no `field:` is the value of such a field all the same: a web address, or one word with a digit that a
 * `pattern` describes whole (`ORD-17`). A pattern may take any word, and a word alone may be a refusal.
 */
export function isBareValue({ kind, settings: { pattern } }: FieldSpec, text: string): boolean {
  if (kind === "url") return WEB_ADDRESS.test(text);
  return pattern !== undefined && /^(?=\D*\d)\S+$/u.test(text) && coversAll(pattern, text);
}

/** The one plain value a reply is, as it is written: a choice has no quotes. */
const scalarText = (spec: FieldSpec): string =>
  spec.kind === "one-of" ? (spec.settings.values ?? []).join(" or ") : valueText(spec);

/**
 * What the reply must look like: `a plain value: <whole number>`, `a line: note: <text>` for a value that may be somebody's word, or the
 * JSON object keyed by the missing fields.
 */
export function expectedReplyOf(fields: readonly MissingInputField[]): string {
  const scalar = scalarAnswerOf(fields);
  if (scalar !== undefined)
    return isSaidByName(scalar.spec)
      ? `a line: ${scalar.spec.name}: ${scalarText(scalar.spec)}`
      : `a plain value: ${scalarText(scalar.spec)}`;
  const keys = fields.map(({ name, shape }) => `${JSON.stringify(name)}: ${shapeText(shape)}`);
  return `a JSON object: {${keys.join(", ")}}`;
}

/** What a missing field means, from the prompts of its DTO: `orderId: the order; amount: the amount to pay`. */
export const descriptionOf = (shape: InputFieldShape): string =>
  dtosOf(shape)
    .dtos.map((dto) =>
      fieldsOf(dto)
        .map(({ name, settings }) =>
          settings.prompt === undefined ? name : `${name}: ${settings.prompt}`,
        )
        .join("; "),
    )
    .join(" | ");
