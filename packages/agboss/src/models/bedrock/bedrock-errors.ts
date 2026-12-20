import { statusOfException } from "../../cloud/aws-exception-status.js";
import { isRecord } from "./bedrock-types.js";

/**
 * A Bedrock error: the JSON `{ message }` of an HTTP answer (its type in `x-amzn-ErrorType`) or the
 * `:exception-type` of a stream's frame. It carries the HTTP status the type means, so what decides a
 * fallback (`isFailoverError`: 401/402/408/429/5xx; 403/404 only when the type names the provider) reads it.
 */

const MAX_MESSAGE = 500;

/**
 * A refused signature's message goes on with the canonical request AWS expected — its signed headers,
 * `x-amz-security-token` among them: a message is kept only up to there, so no key reaches an error,
 * a span or a record.
 */
// Stryker disable next-line Regex: equivalent: the greedy `[\s\S]*` reaches the end of the text with or without its `$`
const CANONICAL = /\s*The Canonical String for this request should have been[\s\S]*$/;

export class BedrockError extends Error {
  override name = "BedrockError";

  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message.replace(CANONICAL, "").slice(0, MAX_MESSAGE));
  }
}

/** The error of a stream's exception frame: its type and its payload's `message`. */
export function errorOfException(type: string | undefined, payload: unknown): BedrockError {
  const name = type ?? "internalServerException";
  const message =
    isRecord(payload) && typeof payload.message === "string" ? payload.message : "the call failed";
  return new BedrockError(statusOfException(name), name, message);
}

/** The error a non-2xx answer is: its type from the header, its message from the body. */
export async function errorOfResponse(response: Response): Promise<BedrockError> {
  const body: unknown = await response.json().catch(() => undefined);
  const header = response.headers.get("x-amzn-errortype");
  const type =
    header !== null && header !== ""
      ? (header.split(":")[0] ?? header)
      : isRecord(body) && typeof body.__type === "string"
        ? // Stryker disable next-line StringLiteral: equivalent: split always yields a last element; the fallback is for the type checker alone
          (body.__type.split("#").at(-1) ?? "UnknownError")
        : "UnknownError";
  const raw = isRecord(body) ? (body.message ?? body.Message) : undefined;
  const message = typeof raw === "string" ? raw : `the API answered ${String(response.status)}`;
  return new BedrockError(response.status, type, message);
}

/** Whether a refused answer says the keys are expired (so a renewal and one more try may help). */
export function isExpiredToken(error: BedrockError): boolean {
  return /^(?:ExpiredToken|InvalidToken|RequestExpired)/i.test(error.type);
}
