import type { CacheControl } from "../wire.js";

/**
 * The Anthropic Messages API as this driver writes it (`POST /v1/messages`): the blocks, the turns
 * and the request body. Plain data, the wire's own names; nothing here is a LangChain type.
 */

/** One content block of a turn: `type` and the block's own fields (`text`, `source`, `input`, …). */
export interface WireBlock {
  readonly type: string;
  readonly cache_control?: CacheControl;
  readonly [field: string]: unknown;
}

/** One turn: the API knows two roles; a tool's result is a user turn's `tool_result` block. */
export interface WireTurn {
  readonly role: "user" | "assistant";
  readonly content: readonly WireBlock[];
}

/** A tool as the API takes it. */
export interface WireTool {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Readonly<Record<string, unknown>>;
  readonly cache_control?: CacheControl;
}

/** The request body of `POST /v1/messages`. */
export interface MessagesBody {
  readonly model: string;
  readonly max_tokens: number;
  readonly messages: readonly WireTurn[];
  readonly system?: readonly WireBlock[];
  readonly tools?: readonly WireTool[];
  readonly tool_choice?: Readonly<Record<string, unknown>>;
  readonly thinking?: Readonly<Record<string, unknown>>;
  readonly output_config?: Readonly<Record<string, unknown>>;
  readonly temperature?: number;
  readonly stream?: boolean;
}

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
