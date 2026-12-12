/**
 * A failed Gemini API call (#1518): the HTTP status and the message of its `{ error: { code, status,
 * message } }` body. `status` is read by the failover and the breaker (`isFailoverError`); `code` names
 * the provider's own state (a refused key) in the framework's vocabulary. The message is the API's own
 * text, never the request: no key, no credential and no prompt is in it.
 */
export class GeminiApiError extends Error {
  override name = "GeminiApiError";
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(`Gemini API: HTTP ${String(status)}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The longest message of an answer that is kept. */
const MOST_SHOWN = 400;

/** What a body that is no `{ error }` is shown as. */
const NO_MESSAGE = "the answer carries no error message";

/** The Google status words that say the key or the credential, not the request, was refused. */
const CREDENTIAL_STATUSES: ReadonlySet<string> = new Set(["UNAUTHENTICATED"]);

/** The API's `{ error: { status, message } }` of a body, parsed; absent for any other body. */
function errorOf(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    const error = isRecord(parsed) ? parsed.error : undefined;
    return isRecord(error) ? error : undefined;
  } catch {
    return undefined;
  }
}

/** The error of a non-2xx answer: its status, the API's message, and the credential code when the key was refused. */
export async function apiErrorOf(response: Response): Promise<GeminiApiError> {
  const error = errorOf(await response.text().catch(() => ""));
  const message = typeof error?.message === "string" ? error.message : NO_MESSAGE;
  const status = typeof error?.status === "string" ? error.status : "";
  // 401 is the credential's, whatever the body says; a 400 `API_KEY_INVALID` is the key's too
  const refused = response.status === 401 || CREDENTIAL_STATUSES.has(status);
  const keyInvalid = /API_KEY_INVALID|API key not valid/i.test(message);
  const code = refused || keyInvalid ? "invalid_api_key" : undefined;
  // AI Studio answers a key it does not know with a 400: the credential's refusal, so a 401 to the failover and the breaker
  const http = keyInvalid && response.status === 400 ? 401 : response.status;
  return new GeminiApiError(http, message.slice(0, MOST_SHOWN), code);
}
