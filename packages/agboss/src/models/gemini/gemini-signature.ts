import type { ToolCall } from "../../langchain-adapter/messages.js";
import { modelIdOf } from "./gemini-capabilities.js";
import { isRecord } from "../calls/event-stream.js";

/**
 * A Gemini 3 answer signs the thinking behind each function call (`thoughtSignature`) and wants it back
 * with that call in the next turn of the tool loop (#1518). The framework keeps an assistant message as
 * its text and tool calls only, so the signature rides on the tool call itself, in a field of its own,
 * with the model that signed it: a signature is only good for the model that made it, so a call that
 * another model made, or a Gemini of another name signed, is sent without one — never with a foreign one.
 */

/** What a tool call keeps of the signature: the text, and the model id that signed it. */
export interface ThoughtSignature {
  readonly thoughtSignature: string;
  readonly model: string;
}

/** The signature to send with `call` to `model`: the one `model` signed, none for a call of any other. */
export function signatureFor(call: ToolCall, model: string): string | undefined {
  const held: unknown = Reflect.get(call, "gemini");
  if (!isRecord(held) || held.model !== modelIdOf(model)) return undefined;
  return typeof held.thoughtSignature === "string" ? held.thoughtSignature : undefined;
}

/** `call` carrying `signature` signed by `model`; `call` itself when the part had none. */
export function signedCall(call: ToolCall, signature: string | undefined, model: string): ToolCall {
  if (signature === undefined) return call;
  const held: ThoughtSignature = { thoughtSignature: signature, model: modelIdOf(model) };
  return { ...call, gemini: held } as ToolCall;
}
