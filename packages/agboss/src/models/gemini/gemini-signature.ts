import type { ToolCall } from "@langchain/core/messages";
import { modelIdOf } from "./gemini-capabilities.js";

/**
 * A Gemini 3 answer signs the thinking behind each function call (`thoughtSignature`) and wants it back
 * with that call in the next turn of the tool loop (#1518). The framework keeps an assistant message as
 * its text and tool calls only, so the signature rides on the tool call itself, in a field of its own,
 * with the model that signed it: a signature is only good for the model that made it, so a call that
 * another model made, or a Gemini of another name signed, is sent without one — never with a foreign one.
 */

/** What a tool call keeps of the signature. */
export interface ThoughtSignature {
  readonly thoughtSignature: string;
  /** The model id that signed it. */
  readonly model: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The signature a tool call carries, for any model. */
function carriedBy(call: ToolCall): ThoughtSignature | undefined {
  const held: unknown = Reflect.get(call, "gemini");
  if (!isRecord(held)) return undefined;
  const { thoughtSignature, model } = held;
  return typeof thoughtSignature === "string" && typeof model === "string"
    ? { thoughtSignature, model }
    : undefined;
}

/** The signature to send with `call` to `model`: the one `model` signed, none for a call of any other. */
export function signatureFor(call: ToolCall, model: string): string | undefined {
  const carried = carriedBy(call);
  return carried?.model === modelIdOf(model) ? carried.thoughtSignature : undefined;
}

/** `call` carrying `signature` signed by `model`; `call` itself when the part had none. */
export function signedCall(call: ToolCall, signature: string | undefined, model: string): ToolCall {
  if (signature === undefined) return call;
  const held: ThoughtSignature = { thoughtSignature: signature, model: modelIdOf(model) };
  return { ...call, gemini: held } as ToolCall;
}
