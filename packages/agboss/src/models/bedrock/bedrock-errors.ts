import { awsErrorTextOf } from "../../cloud/aws-error-text.js";
import { bytesWithin } from "../../cloud/bounded-body.js";
import { textWithoutEchoed } from "../echoed-secrets.js";
import { parsedJson } from "../calls/event-stream.js";
import { statusOfException } from "../../cloud/aws-exception-status.js";
import { isRecord } from "./bedrock-types.js";

/**
 * A Bedrock error: the JSON `{ message }` of an HTTP answer (its type in `x-amzn-ErrorType`) or the
 * `:exception-type` of a stream's frame. It carries the HTTP status the type means, so what decides a
 * fallback (`isFailoverError`: 401/402/408/429/5xx; 403/404 only when the type names the provider) reads it.
 */

const MAX_MESSAGE = 500;

/** The most of an error's body that is read: its type and message fit in far less. */
export const MOST_ERROR_BYTES = 1024 * 1024;

/**
 * The most of an answer that is read (#1618): a Converse answer or an embedding's is text and numbers, and one
 * that runs past this is no answer but a fault. A bound on what is read, never on what a model may answer: a
 * longer answer is the provider's to give as a stream.
 */
export const MOST_ANSWER_BYTES = 64 * 1024 * 1024;

export class BedrockError extends Error {
  override name = "BedrockError";

  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    // its first line, never the canonical request a refused signature quotes (it holds the session token)
    super(awsErrorTextOf(message, MAX_MESSAGE));
  }
}

/**
 * The error of a stream's exception frame: its type and its payload's `message`, without the `secrets` its request carried: the
 * frames are not scrubbed on their way, for each has a checksum.
 */
export function errorOfException(
  type: string | undefined,
  payload: unknown,
  secrets: readonly string[] = [],
): BedrockError {
  const name = type ?? "internalServerException";
  const message =
    isRecord(payload) && typeof payload.message === "string" ? payload.message : "the call failed";
  // before it is cut to its length: no part of a secret is left at the cut
  return new BedrockError(statusOfException(name), name, textWithoutEchoed(message, secrets));
}

/** The error a non-2xx answer is: its type from the header, its message from the body. */
export async function errorOfResponse(response: Response): Promise<BedrockError> {
  // an error's body is read up to MOST_ERROR_BYTES: past it, none — which decodes to no text, so no JSON: no body
  const body: unknown = parsedJson(
    new TextDecoder().decode(await bytesWithin(response, MOST_ERROR_BYTES)),
  );
  const header = response.headers.get("x-amzn-errortype");
  const type =
    header !== null && header !== ""
      ? String(header.split(":", 1))
      : isRecord(body) && typeof body.__type === "string"
        ? String(body.__type.split("#").slice(-1))
        : "UnknownError";
  const raw = isRecord(body) ? (body.message ?? body.Message) : undefined;
  const message = typeof raw === "string" ? raw : `the API answered ${String(response.status)}`;
  return new BedrockError(response.status, type, message);
}

/** Whether a refused answer says the keys are expired (so a renewal and one more try may help). */
export function isExpiredToken(error: BedrockError): boolean {
  return /^(?:ExpiredToken|InvalidToken|RequestExpired)/i.test(error.type);
}
