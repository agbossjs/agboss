import { isRecord } from "../calls/event-stream.js";

/**
 * An Azure OpenAI error: `{ error: { code, message } }` of an HTTP answer, or as an `error` event of a
 * stream. It carries the HTTP status, so what decides a fallback (`isFailoverError`: 401/402/408/429/5xx) reads it,
 * and the `code` (`content_filter`, `429`, …).
 */

const MAX_MESSAGE = 500;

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
export function errorOfObject(error: unknown, status = 500): AzureError {
  const code =
    isRecord(error) && (typeof error.code === "string" || typeof error.code === "number")
      ? String(error.code)
      : "api_error";
  const message =
    isRecord(error) && typeof error.message === "string" ? error.message : "the call failed";
  return new AzureError(status, code, message);
}

/** The error a non-2xx answer is: its body's `error` when it has one, else its status. */
export async function errorOfResponse(response: Response): Promise<AzureError> {
  const body: unknown = await response.json().catch(() => undefined);
  const error = isRecord(body) ? body.error : undefined;
  return errorOfObject(
    error ?? { code: "api_error", message: `the API answered ${String(response.status)}` },
    response.status,
  );
}
