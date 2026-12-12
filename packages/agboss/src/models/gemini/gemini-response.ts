import { z } from "zod";
import type { ToolCall } from "@langchain/core/messages";
import { FinishReason } from "../finish-reason.js";
import { signedCall } from "./gemini-signature.js";
import type { GeminiUsage } from "./gemini-pricing.js";

/** What the Gemini API answers (#1518), as far as the driver reads it; any other field passes. */
const count = z.number().int().nonnegative();

const PartSchema = z.looseObject({
  text: z.string().optional(),
  thought: z.boolean().optional(),
  thoughtSignature: z.string().optional(),
  functionCall: z
    .looseObject({
      name: z.string(),
      args: z.record(z.string(), z.unknown()).optional(),
      id: z.string().optional(),
    })
    .optional(),
});

const CandidateSchema = z.looseObject({
  content: z.looseObject({ parts: z.array(PartSchema).optional() }).optional(),
  finishReason: z.string().optional(),
});

const UsageSchema = z.looseObject({
  promptTokenCount: count.optional(),
  candidatesTokenCount: count.optional(),
  thoughtsTokenCount: count.optional(),
  cachedContentTokenCount: count.optional(),
  totalTokenCount: count.optional(),
});

const ResponseSchema = z.looseObject({
  candidates: z.array(CandidateSchema).optional(),
  usageMetadata: UsageSchema.optional(),
  modelVersion: z.string().optional(),
  responseId: z.string().optional(),
  promptFeedback: z.looseObject({ blockReason: z.string().optional() }).optional(),
});

/** One `generateContent` answer, or one event of `streamGenerateContent`. */
export type GeminiResponse = z.infer<typeof ResponseSchema>;

/** An answer that is no `generateContent` response: the field that is wrong, never the body. */
export class GeminiResponseError extends Error {
  override name = "GeminiResponseError";

  constructor(field: string) {
    super(`Gemini API: the answer is not a generateContent response (${field})`);
  }
}

/** The answer of a parsed JSON body. @throws GeminiResponseError when it is none. */
export function responseOf(body: unknown): GeminiResponse {
  const parsed = ResponseSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw new GeminiResponseError(parsed.error.issues[0]?.path.join(".") ?? "body");
}

/** What the answer says the model said: its text and its tool calls, the thinking left out. */
export interface GeminiDelta {
  readonly text: string;
  readonly calls: readonly ToolCall[];
}

/** Where the numbering of a response's tool calls stands: Gemini's calls carry no id of their own. */
export interface CallNumbering {
  responseId: string | undefined;
  next: number;
}

/** The text of a part that is no thinking. */
const spokenOf = (part: z.infer<typeof PartSchema>): string =>
  part.thought === true || part.text === undefined ? "" : part.text;

/** The delta of one answer or event, its tool calls numbered after those before it and carrying their signatures. */
export function deltaOf(
  response: GeminiResponse,
  numbering: CallNumbering,
  model: string,
): GeminiDelta {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const calls = parts.flatMap((part) => {
    const call = part.functionCall;
    if (call === undefined) return [];
    const id = call.id ?? `${numbering.responseId ?? "gemini"}-${String(numbering.next)}`;
    numbering.next += 1;
    const made: ToolCall = { name: call.name, args: call.args ?? {}, id, type: "tool_call" };
    return [signedCall(made, part.thoughtSignature, model)];
  });
  return { text: parts.map(spokenOf).join(""), calls };
}

/** What the answer used, as `usageMetadata` reports it. */
export const usageOf = (response: GeminiResponse): GeminiUsage | undefined =>
  response.usageMetadata;

/** How a candidate's `finishReason` reads in the framework's words, or why the answer cannot be used. */
export type Finish =
  | { readonly kind: "finished"; readonly reason: FinishReason }
  | { readonly kind: "failed"; readonly name: string };

const FILTERED: ReadonlySet<string> = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "LANGUAGE",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
]);

/** A candidate's `finishReason` (and a prompt's `blockReason`) as the framework reads why a model stopped. */
export function finishOf(
  reason: string | undefined,
  blocked: string | undefined,
  hasCalls: boolean,
): Finish {
  if (blocked !== undefined && blocked !== "")
    return { kind: "finished", reason: FinishReason.ContentFilter };
  if (reason === "STOP")
    return { kind: "finished", reason: hasCalls ? FinishReason.ToolCalls : FinishReason.Stop };
  if (reason === "MAX_TOKENS") return { kind: "finished", reason: FinishReason.Length };
  if (reason !== undefined && FILTERED.has(reason))
    return { kind: "finished", reason: FinishReason.ContentFilter };
  return { kind: "failed", name: reason === undefined || reason === "" ? "missing" : reason };
}

/** The `finishReason` of the answer's first candidate. */
export const finishReasonOf = (response: GeminiResponse): string | undefined => {
  const reason = response.candidates?.[0]?.finishReason;
  return reason === "" || reason === "FINISH_REASON_UNSPECIFIED" ? undefined : reason;
};

/** An answer that ended in a way that is no answer: its `finishReason`, never the text it came with. */
export class GeminiFinishError extends Error {
  override name = "GeminiFinishError";

  constructor(readonly finishReason: string) {
    super(`Gemini API: the answer ended with finishReason ${finishReason}`);
  }
}
