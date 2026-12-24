import { ConfigError } from "../../core/error-families/config-errors.js";
import { NOT_JSON, isRecord, parsedJson } from "../calls/event-stream.js";
import type { EmbeddingAnswer } from "../handler.js";
import { ModelCallError } from "../circuit-breaker.js";

/**
 * What every embeddings driver reads of an answer (#1519): vectors that are lists of finite numbers, one per
 * text and all of one length (the length asked, when one was), and a failed call as an error that names its
 * HTTP status and the API's own message — never the request, its texts or a credential.
 */

/** A failed embeddings call: the status the failover and the breaker read, and the API's message. */
export class EmbeddingsApiError extends Error {
  override name = "EmbeddingsApiError";
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(`embeddings API: HTTP ${String(status)}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

/** The longest message of an answer that is kept. */
const MOST_SHOWN = 400;

/** The error of a non-2xx answer: the `{ error: { message } }` (or `{ error: "…" }`) of its body, cut short. */
export async function embeddingsErrorOf(response: Response): Promise<EmbeddingsApiError> {
  const body = parsedJson(await response.text());
  const error = isRecord(body) ? body.error : undefined;
  const raw = isRecord(error) ? error.message : error;
  const message = typeof raw === "string" ? raw : "the answer carries no error message";
  const code = response.status === 401 ? "invalid_api_key" : undefined;
  return new EmbeddingsApiError(response.status, message.slice(0, MOST_SHOWN), code);
}

/** The body of a 2xx answer as JSON; one that is none is a refusal of the provider. */
export async function answerOf(response: Response, dialect: string): Promise<unknown> {
  const body = parsedJson(await response.text());
  if (body === NOT_JSON) throw malformed(dialect, "an answer that is no JSON");
  return body;
}

export const malformed = (dialect: string, what: string): ConfigError.ModelProvider =>
  new ConfigError.ModelProvider({ message: `${dialect}: the embeddings API sent ${what}` });

/** A vector of the answer: a non-empty list of finite numbers, else a refusal naming its place. */
export function vectorOf(values: unknown, dialect: string, index: number): Float32Array {
  if (!Array.isArray(values) || values.length === 0)
    throw malformed(dialect, `no vector for text ${String(index)}`);
  const vector = new Float32Array(values.length);
  values.forEach((value: unknown, at) => {
    // `Number.isFinite` is false for what is no number (a text, `null`) and for NaN and the infinite
    if (!Number.isFinite(value))
      throw malformed(dialect, `a value of the vector of text ${String(index)} that is no number`);
    vector[at] = value as number;
  });
  return vector;
}

/**
 * The answer's vectors checked against what was asked: one per text, all of one length, the length asked
 * when `dimensions` is set — a vector of another length could not be searched against the index.
 */
export function checkedVectors(
  vectors: readonly Float32Array[],
  asked: { readonly texts: number; readonly dimensions?: number | undefined },
  dialect: string,
): readonly Float32Array[] {
  if (vectors.length !== asked.texts)
    throw malformed(dialect, `${String(vectors.length)} vectors for ${String(asked.texts)} texts`);
  const length = asked.dimensions ?? vectors[0]?.length;
  const wrong = vectors.findIndex((vector) => vector.length !== length);
  if (wrong >= 0)
    throw malformed(
      dialect,
      // Stryker disable next-line OptionalChaining: equivalent: `wrong` is the index of a vector of the list
      `a vector of ${String(vectors[wrong]?.length)} dimensions for text ${String(wrong)} where ${String(length)} were asked`,
    );
  return vectors;
}

/** A count of tokens an answer reported: a whole number from 0, else none. */
export const tokenCountOf = (value: unknown): number | undefined =>
  // `Number.isInteger` is false for what is no number
  Number.isInteger(value) && (value as number) >= 0 ? (value as number) : undefined;

/** One token per three UTF-8 bytes of each text, rounded up: the tokens of an answer that reports none. */
export const estimatedTokensOf = (texts: readonly string[]): number =>
  texts.reduce((sum, text) => sum + Math.ceil(Buffer.byteLength(text) / 3), 0);

const recordsOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** The prompt tokens an OpenAI answer reports, if it reports any. */
export function openAiTokensOf(answer: unknown): number | undefined {
  const usage = isRecord(answer) ? answer.usage : undefined;
  return isRecord(usage)
    ? (tokenCountOf(usage.prompt_tokens) ?? tokenCountOf(usage.total_tokens))
    : undefined;
}

/** An OpenAI answer: the vectors in the order of `index`, its prompt tokens and its model. */
export function openAiAnswerOf(
  answer: unknown,
  texts: readonly string[],
  dialect: string,
): EmbeddingAnswer {
  const data = recordsOf(isRecord(answer) ? answer.data : undefined);
  const ordered = orderedByIndex(data, dialect);
  const vectors = ordered.map((one, at) =>
    vectorOf(isRecord(one) ? one.embedding : undefined, dialect, at),
  );
  const reported = openAiTokensOf(answer);
  const version = isRecord(answer) && typeof answer.model === "string" ? answer.model : undefined;
  return {
    vectors,
    ...(reported === undefined
      ? { inputTokens: estimatedTokensOf(texts), isEstimated: true }
      : { inputTokens: reported }),
    ...(version === undefined ? {} : { modelVersion: version }),
  };
}

const indexOf = (item: unknown): number | undefined =>
  isRecord(item) && typeof item.index === "number" ? item.index : undefined;

/**
 * The items in the order of their `index` — each text's own vector, whatever order the server sent them in;
 * as sent when none has one. Indexes that are not 0 to n − 1, each once, would pair a text with another's vector.
 */
function orderedByIndex(data: readonly unknown[], dialect: string): readonly unknown[] {
  const indexes = data.map(indexOf);
  if (indexes.every((index) => index === undefined)) return data;
  const ordered: unknown[] = [];
  data.forEach((item, at) => {
    const index = indexes[at] ?? -1;
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= data.length ||
      ordered[index] !== undefined
    )
      throw malformed(dialect, "vectors whose indexes are not 0 to n - 1, each once");
    ordered[index] = item;
  });
  return ordered;
}

/** What a refusal of an input too long for the model says (Titan, Cohere, Azure: each in its own words). */
const TOO_LONG =
  /too (?:long|many)|exceed|maximum (?:input|context|number of tokens)|max(?:imum)? (?:input )?(?:tokens|length)|truncat/i;

/** The call a refusal answers: the dialect that read it, the provider and the model asked. */
export interface RefusedEmbedding {
  readonly dialect: string;
  readonly provider: string;
  readonly model: string;
}

/**
 * A 400 that says a text is longer than the model takes, as the refusal of an input it is (#1618; review 0.1.4
 * M-3): `model.unsupported-input` of a `text` part — the caller's input, never the driver's configuration: not
 * retried, not counted by the breaker, no fallback. The call fails closed, nothing is cut — a text searched for
 * what it no longer says would poison the index. The provider's error (its status) is the cause. `undefined` for
 * any other error.
 */
export function tooLongRefusalOf(
  error: unknown,
  call: RefusedEmbedding,
): ModelCallError | undefined {
  const { status, message } = error as { readonly status?: unknown; readonly message?: unknown };
  if (status !== 400 || typeof message !== "string" || !TOO_LONG.test(message)) return undefined;
  return new ModelCallError({
    code: "model.unsupported-input",
    provider: call.provider,
    model: call.model,
    kind: "text",
    mediaType: "text/plain",
    message: `${call.dialect}: a text is longer than the model takes, and none is cut (${message.slice(0, 200)})`,
    cause: error,
  });
}
