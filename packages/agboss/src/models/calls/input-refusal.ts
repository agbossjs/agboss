import { bytesWithin } from "../../cloud/bounded-body.js";
import { exceptionTypeOf } from "../../cloud/aws-exception-status.js";
import { ModelCallError } from "../circuit-breaker.js";
import type { ModelInputKind } from "../content.js";
import { refusalOfStatus } from "../model-failure.js";
import { parsedJson } from "./event-stream.js";
import { isRenewedOnType, mostBytesOf, renewedOnStatusOf } from "./per-attempt.js";

/**
 * A provider's 4xx that says the model cannot take an input (#899 §2): OpenRouter answers `404`
 * "No endpoints found that support image input" / "…input modalities: image", other
 * OpenAI-compatible servers a `400` with an `unsupported_*` code. It is the same
 * `model.unsupported-input` a transport's `ModelProviderInputError` is: the caller's input is wrong,
 * the provider is well — never retried, never counted by the breaker.
 */

const REFUSING_STATUSES = new Set([400, 404, 422]);

/** The kinds an error names; one that names none of them (a PDF, a file, a document) is a file. */
const NAMES: readonly (readonly [RegExp, ModelInputKind])[] = [
  [/\bimages?\b/i, "image"],
  [/\baudio\b/i, "audio"],
  [/\bvideo\b/i, "video"],
];

const SAYS_INPUT =
  /(?:support|accept|take)s?[^."]{0,60}\binput|input[ _-]modalit|modalit[^."]{0,40}(?:not|un)[^."]{0,20}support|unsupported[_ -](?:input|modalit|content)/i;

/** The `error` of an error body as it is read: any of its fields may be missing or of another type. */
interface ErrorBody {
  readonly error: Readonly<Record<string, unknown>>;
}

/**
 * What an error body says: its error's message, code and type, as one text. A body that is no JSON, or whose
 * `error` is missing, says nothing (its read throws: `null` has no fields to take).
 */
function sayingOf(body: string): string {
  try {
    const { message, code, type } = (JSON.parse(body) as ErrorBody).error;
    return [message, code, type].filter((part) => typeof part === "string").join(" ");
  } catch {
    // no JSON, or no error in it
  }
  // Stryker disable next-line StringLiteral: what is said when nothing is: any text no refusal pattern reads
  return "";
}

/** The kind of input an error body says the model cannot take; `undefined` when it says no such thing. */
export function refusedKindOf(status: number, body: string): ModelInputKind | undefined {
  if (!REFUSING_STATUSES.has(status)) return undefined;
  const saying = sayingOf(body);
  if (!SAYS_INPUT.test(saying)) return undefined;
  return NAMES.find(([pattern]) => pattern.test(saying))?.[1] ?? "file";
}

/** The media type of the first part of that kind in the request that was sent (a data URL's). */
function mediaTypeSentOf(request: string, kind: ModelInputKind): string {
  const field =
    kind === "image" || kind === "video"
      ? /"url":"data:([^;"]+);base64/
      : /"file_data":"data:([^;"]+);base64/;
  const sent = field.exec(request)?.[1];
  if (sent !== undefined) return sent;
  // an audio part has no media type on the wire, only its format
  const format = kind === "audio" ? /"format":"([a-z0-9]+)"/.exec(request)?.[1] : undefined;
  return format === undefined ? "unknown" : `audio/${format}`;
}

/** What is known of the call a refusal answers. */
export interface RefusedCall {
  readonly provider: string;
  /** The request body as it was sent. */
  readonly body: string | undefined;
  /** The most of the answer's body that is read (the caller's own bound, #1618); none: all of it. */
  readonly mostBytes?: number | undefined;
}

/**
 * The text of an answer's body, read whole — or, under the caller's bound, up to it: past it, an empty text (the
 * rest is not read), which says no refusal.
 */
export async function bodyTextOf(
  response: Response,
  mostBytes: number | undefined,
): Promise<string> {
  if (mostBytes === undefined) return await response.text();
  return new TextDecoder().decode((await bytesWithin(response, mostBytes)) ?? new Uint8Array());
}

/** The `ModelCallError` of a refused input, from the response of the call that was sent; none for any other response. */
export async function refusalOfResponse(
  response: Response,
  call: RefusedCall,
): Promise<ModelCallError | undefined> {
  if (!REFUSING_STATUSES.has(response.status)) return undefined;
  const kind = refusedKindOf(response.status, await bodyTextOf(response.clone(), call.mostBytes));
  if (kind === undefined) return undefined;
  // Stryker disable next-line StringLiteral: no request body names no model and no part, whatever text stands for it
  const sent = call.body ?? "";
  const mediaType = mediaTypeSentOf(sent, kind);
  const model = /"model":"([^"]+)"/.exec(sent)?.[1] ?? "";
  return new ModelCallError({
    code: "model.unsupported-input",
    provider: call.provider,
    model,
    kind,
    mediaType,
    message: `${model} cannot take a ${kind} part (${mediaType}): the provider refused it`,
  });
}

const HTTP_FORBIDDEN = 403;

/**
 * What an answer of an error status that is no retried failure means to the breaker (`refusalOfStatus`). One whose
 * status, or AWS exception type, its caller renews its credential on is the request's own refusal (nothing told),
 * until the renewed request's answer.
 */
export async function refusalMeaningOf(
  response: Response,
  status: number,
  init: RequestInit | undefined,
): Promise<"provider" | "request" | undefined> {
  // Stryker disable next-line StringLiteral: equivalent: the breaker is told only of "provider" (a failure) or of no refusal (a success); any other value tells it nothing, as "request" does
  if (status === renewedOnStatusOf(init)) return "request";
  if (status < HTTP_FORBIDDEN) return refusalOfStatus(status);
  // a body that breaks off says nothing: the headers are read all the same
  const body = await bodyTextOf(response.clone(), mostBytesOf(init)).catch(() => "");
  const type = exceptionTypeOf(response.headers, parsedJson(body));
  return isRenewedOnType(init, type) ? "request" : refusalOfStatus(status, body, type);
}
