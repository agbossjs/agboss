import { ValidationError } from "../core/error-families/effect-errors.js";
import type { FieldSpec } from "../dto/types.js";
import {
  isBareValue,
  isSaidByName,
  kindText,
  scalarAnswerOf,
  type MissingInputField,
} from "./missing-input-format.js";
import { exactJsonOf, exactNumberOf, isGrouped } from "./spelled-reply.js";

/**
 * A free-text reply to the ask for missing inputs read without a model: the JSON object the ask is answered with, or the
 * plain value when one plain value is all it waits for. The text is taken literally — nothing in it is guessed — and the
 * answer it gives is validated like a typed decision. A field whose value may be somebody's word cannot refuse a question or a "wait", so its
 * value is one the person says it is: `field: value`.
 */

/** What the text gave: the validated answer, or why it is none. */
export type PlainReading =
  | { readonly kind: "read"; readonly decision: unknown }
  | { readonly kind: "unread"; readonly cause: unknown };

const unread = (cause: unknown): PlainReading => ({ kind: "unread", cause });

const INTEGER = /^[+-]?\d+$/u;
const DECIMAL = /^[+-]?\d+(?:\.\d+)?$/u;

/** The number the whole text spells; the text itself when it spells none exactly, which its DTO refuses. */
const numberOf = (text: string, spelling: RegExp): unknown =>
  spelling.test(text) ? (exactNumberOf(text) ?? text) : text;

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
    case "decimal-string":
      if (isGrouped(text)) throw new SyntaxError("the number can be read in two ways");
      return text;
    default:
      return text;
  }
}

/** What follows `field:` in the reply; a `SyntaxError` when it does not say so, or says only what the card showed. */
function saidValueOf(spec: FieldSpec, text: string): string {
  const label = `${spec.name}:`;
  const value = text.startsWith(label) ? text.slice(label.length).trim() : "";
  if (value === "" || value === kindText(spec.kind))
    throw new SyntaxError(`the reply does not say what ${spec.name} is`);
  return value;
}

/** The answer the text spells, before validation; a `SyntaxError` for a text that spells none, or two. */
function answerIn(fields: readonly MissingInputField[], text: string): unknown {
  const scalar = scalarAnswerOf(fields);
  // a text that opens an object is meant as one: never taken as a plain text by accident
  if (scalar === undefined || text.startsWith("{")) return exactJsonOf(text);
  const { field, spec } = scalar;
  const isBare =
    !isSaidByName(spec) || (!text.startsWith(`${spec.name}:`) && isBareValue(spec, text));
  const value = isBare ? scalarOf(spec, text) : saidValueOf(spec, text);
  return { [field]: { [spec.name]: value } };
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
