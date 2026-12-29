/**
 * The Bedrock Converse API as this driver writes it (`POST /model/{id}/converse`): the blocks, the
 * messages and the request body. Plain data, the wire's own names; nothing here is a LangChain type.
 */

/** A content block: exactly one key names its kind (`text`, `image`, `toolUse`, `cachePoint`, …). */
export type WireBlock = Readonly<Record<string, unknown>>;

/** One message: Converse knows two roles; a tool's result is a user message's `toolResult` block. */
export interface WireMessage {
  readonly role: "user" | "assistant";
  readonly content: readonly WireBlock[];
}

/** The marker of a prompt-cache checkpoint, kept for `ttl` (none: the API's five minutes). */
export const cachePointOf = (ttl?: "1h"): WireBlock => ({
  cachePoint: { type: "default", ...(ttl === undefined ? {} : { ttl }) },
});

/** The request body of `converse` and `converse-stream`. */
export interface ConverseBody {
  readonly messages: readonly WireMessage[];
  readonly system?: readonly WireBlock[];
  readonly inferenceConfig: Readonly<Record<string, unknown>>;
  readonly toolConfig?: {
    readonly tools: readonly WireBlock[];
    readonly toolChoice?: Readonly<Record<string, unknown>>;
  };
  readonly additionalModelRequestFields?: Readonly<Record<string, unknown>>;
  readonly outputConfig?: Readonly<Record<string, unknown>>;
  readonly guardrailConfig?: Readonly<Record<string, unknown>>;
}

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
