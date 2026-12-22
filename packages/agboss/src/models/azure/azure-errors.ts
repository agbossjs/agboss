import { bytesWithin } from "../../cloud/bounded-body.js";
import { isRecord, parsedJson } from "../calls/event-stream.js";

/**
 * An Azure OpenAI error: `{ error: { code, message } }` of an HTTP answer, or as an `error` event of a
 * stream. It carries the HTTP status, so what decides a fallback (`isFailoverError`: 401/402/408/429/5xx) reads it,
 * and the `code` (`content_filter`, `429`, …).
 */

const MAX_MESSAGE = 500;

/** The most of an error's body that is read: its code and message fit in far less. */
export const MOST_ERROR_BYTES = 1024 * 1024;

/**
 * The most of an answer that is read (#1618): a completion or an embedding's is text and numbers, and one that runs
 * past this is no answer but a fault. A bound on what is read, never on what a model may answer: a longer answer is
 * the provider's to give as a stream.
 */
export const MOST_ANSWER_BYTES = 64 * 1024 * 1024;

/**
 * The HTTP status an error's `code` means when nothing else gives one (an `error` event inside a stream): a rate
 * limit is a 429 (retried, the provider's), a refusal of the content or of the request a 400 (the caller's). Any
 * other code is the server's.
 */
const STATUS_OF_CODE: ReadonlyMap<string, number> = new Map([
  ["rate_limit_exceeded", 429],
  ["429", 429],
  ["content_filter", 400],
  ["invalid_request_error", 400],
]);

export class AzureError extends Error {
  override name = "AzureError";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message.slice(0, MAX_MESSAGE));
  }
}

/** The error of an `error` object, whatever it holds. */
export function errorOfObject(error: unknown, status?: number): AzureError {
  const code =
    isRecord(error) && (typeof error.code === "string" || typeof error.code === "number")
      ? String(error.code)
      : "api_error";
  const message =
    isRecord(error) && typeof error.message === "string" ? error.message : "the call failed";
  return new AzureError(status ?? STATUS_OF_CODE.get(code) ?? 500, code, message);
}

/** The error a non-2xx answer is: its body's `error` when it has one, else its status. */
export async function errorOfResponse(response: Response): Promise<AzureError> {
  // an error's body is read up to MOST_ERROR_BYTES: past it, none — which decodes to no text, so no JSON: no body
  const body: unknown = parsedJson(
    new TextDecoder().decode(await bytesWithin(response, MOST_ERROR_BYTES)),
  );
  const error = isRecord(body) ? body.error : undefined;
  return errorOfObject(
    error ?? { code: "api_error", message: `the API answered ${String(response.status)}` },
    response.status,
  );
}
