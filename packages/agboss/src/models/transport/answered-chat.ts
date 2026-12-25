import { ZERO_USAGE } from "../../finops/usage.js";
import { parsedJson } from "../calls/event-stream.js";
import { billedAnswer, isPage } from "./billed-answer.js";
import type { PartialSpend } from "./stream-partial.js";

/** Bytes of media in a JSON text: a long quoted run of base64, with or without its `data:` prefix. */
const MEDIA = /"(?:data:[^",]*,)?[A-Za-z0-9+/_=-]{256,}"/g;

const CHARS_PER_TOKEN = 3;

/** The tokens of a JSON text, estimated: one per three characters of it, no bytes of media. */
export const estimatedTokensOfJson = (text: string): number =>
  Math.ceil(text.replace(MEDIA, '""').length / CHARS_PER_TOKEN);

/** What a request is billed when nothing of its 2xx answer could be read: its own tokens, estimated. */
export const requestSpendOf = (init: RequestInit | undefined): PartialSpend | undefined =>
  typeof init?.body === "string"
    ? { usage: { ...ZERO_USAGE, inputTokens: estimatedTokensOfJson(init.body) }, isEstimated: true }
    : undefined;

/** A chat call its provider answered 2xx, whole: how its answer is read, and what it was billed. */
export interface AnsweredChat<T> {
  readonly response: Response;
  /** The request's input tokens, estimated: what an answer that reports no usage is billed by. */
  readonly input: number;
  readonly text: () => Promise<string>;
  /** The usage `body` reports; it may throw or give none (a body of another shape). */
  readonly spentOf: (body: unknown) => PartialSpend | undefined;
  /** What the call gives of the answer; what it throws carries the spend. */
  readonly read: (body: unknown, text: string) => T | Promise<T>;
}

/** The usage an answer reports, when it can be read. */
function reportedOf<T>(answered: AnsweredChat<T>, body: unknown): PartialSpend | undefined {
  try {
    return answered.spentOf(body);
  } catch {
    // no readable usage: falling off returns undefined and bills by estimate
  }
  return undefined;
}

/**
 * A chat answer that is not streamed, read under the rule of every billed call (review 0.1.4 H1): one that is no
 * message — cut inside a tool call's arguments, of another shape, no JSON, broken off mid-body — fails the call with
 * the usage it reported, else an estimate of the request and of what came — none for a page no provider sent.
 */
export async function answeredChat<T>(answered: AnsweredChat<T>): Promise<T> {
  let text = "";
  let body: unknown;
  const estimate = (): PartialSpend | undefined =>
    isPage(answered.response)
      ? undefined
      : {
          usage: {
            ...ZERO_USAGE,
            inputTokens: answered.input,
            outputTokens: estimatedTokensOfJson(text),
          },
          isEstimated: true,
        };
  return await billedAnswer(
    () => reportedOf(answered, body) ?? estimate(),
    async () => {
      text = await answered.text();
      body = parsedJson(text);
      return await answered.read(body, text);
    },
  );
}
