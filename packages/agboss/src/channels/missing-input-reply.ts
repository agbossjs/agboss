import { ValidationError } from "../core/error-families/effect-errors.js";
import type { FieldSpec } from "../dto/types.js";
import { scalarAnswerOf, type MissingInputField } from "./missing-input-format.js";

/**
 * A free-text reply to the ask for missing inputs read without a model: the JSON object the ask is answered with, or the
 * plain value when one plain value is all it waits for. The text is taken literally — nothing in it is guessed — and the
 * answer it gives is validated like a typed decision.
 */

/** What the text gave: the validated answer, or why it is none. */
export type PlainReading =
  | { readonly kind: "read"; readonly decision: unknown }
  | { readonly kind: "unread"; readonly cause: unknown };

const unread = (cause: unknown): PlainReading => ({ kind: "unread", cause });

const INTEGER = /^[+-]?\d+$/u;
const DECIMAL = /^[+-]?\d+(?:\.\d+)?$/u;

/** The number the whole text spells; the text itself when it spells none, which its DTO refuses. */
function numberOf(text: string, spelling: RegExp): unknown {
  const value = Number(text);
  // past the safe range the number is no longer what the person wrote
  return spelling.test(text) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : text;
}

/** A plain text as the value of a field of this kind: a number, `true` / `false`, or the text itself. */
function scalarOf(spec: FieldSpec, text: string): unknown {
  switch (spec.kind) {
    case "integer":
      return numberOf(text, INTEGER);
    case "decimal":
      return numberOf(text, DECIMAL);
    case "flag": {
      const word = text.toLowerCase();
      return word === "true" ? true : word === "false" ? false : text;
    }
    default:
      return text;
  }
}

/** The answer the text spells, before validation; a `SyntaxError` for a text that is no JSON where JSON is needed. */
function answerIn(fields: readonly MissingInputField[], text: string): unknown {
  const scalar = scalarAnswerOf(fields);
  // a text that opens an object is meant as one: never taken as a plain text by accident
  if (scalar === undefined || text.startsWith("{")) return JSON.parse(text) as unknown;
  return { [scalar.field]: { [scalar.spec.name]: scalarOf(scalar.spec, text) } };
}

/** `reply` read as the answer to the missing `fields`; `validate` has the last word. */
export function readPlainReply(
  fields: readonly MissingInputField[],
  reply: string,
  validate: (decision: unknown) => unknown,
): PlainReading {
  let answer: unknown;
  try {
    answer = answerIn(fields, reply.trim());
  } catch (cause) {
    return unread(cause);
  }
  try {
    return { kind: "read", decision: validate(answer) };
  } catch (cause) {
    if (cause instanceof ValidationError.DtoInvalid) return unread(cause);
    throw cause;
  }
}
