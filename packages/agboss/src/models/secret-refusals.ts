import type { Secret } from "../environments/secret.js";
import {
  secretAccepted,
  secretDoubted,
  secretInvalidate,
} from "../environments/secret-verdicts.js";
import type { ProviderFetch } from "./calls/model-call.js";
import { errorWithoutEchoed, withoutEchoed, withoutEchoedErrors } from "./echoed-secrets.js";
import type { LiveSecret } from "./provider-environment.js";

/**
 * What a provider's answer says of the secrets its request was made with (#1619). A refusal condemns the credential the request
 * carried — it is fetched again and, while it cannot be, not served — and nothing else: a header secret beside it, or a key a
 * refused token was derived from, is only fetched again. An answer that accepts the credential clears it.
 */

/** A secret of the driver and the value it had when the request was made. */
export interface SentSecret extends LiveSecret {
  readonly value: string;
}

/** What `secrets` hold now; one that cannot be read is in no request. */
export const sentOf = (secrets: readonly LiveSecret[]): readonly SentSecret[] =>
  secrets.flatMap((one) => {
    try {
      return [{ ...one, value: one.secret.reveal() }];
    } catch {
      return [];
    }
  });

/** Bedrock answers a bad key a 403 of these types; any other 403 is a permission, which no new key gives. */
const REFUSED_CREDENTIAL =
  /^(UnrecognizedClient|InvalidSignature|IncompleteSignature|InvalidClientTokenId|InvalidToken|ExpiredToken|MissingAuthenticationToken)/;

const isRefusedCredential = (response: Response): boolean =>
  response.status === 401 ||
  (response.status === 403 &&
    REFUSED_CREDENTIAL.test(response.headers.get("x-amzn-errortype") ?? ""));

/** The secrets a refusal can be about: the driver's own; the header one of a driver that has no other. */
function credentialsOf(sent: readonly SentSecret[]): readonly SentSecret[] {
  const own = sent.filter((one) => !one.isHeader);
  return own.length === 0 && sent.length === 1 ? sent : own;
}

/** What a form is posted as; a JSON body is never read as one. */
const FORM = /^application\/x-www-form-urlencoded\s*(?:;|$)/i;
/** The longest form that is read: a token exchange's is a few kilobytes, and reading takes the event loop. */
const LONGEST_FORM = 64 * 1024;

/** The fields of the form a request posts; none for any other body. */
function formOf(headers: Headers, body: RequestInit["body"]): string[] {
  if (body instanceof URLSearchParams) return [...body.values()];
  if (typeof body !== "string" || body.length > LONGEST_FORM) return [];
  return FORM.test(headers.get("content-type") ?? "")
    ? [...new URLSearchParams(body).values()]
    : [];
}

/** Whether the request carried `value` as it is: in a header, or as a field of the form it posted. */
export function isCarried(value: string, init: RequestInit | undefined): boolean {
  // a header's outer white space is not sent
  const text = value.trim();
  const headers = new Headers(init?.headers);
  return (
    [...headers.values()].some((header) => header.includes(text)) ||
    formOf(headers, init?.body).includes(value)
  );
}

/** The request's headers; one no header can carry is refused here without the value a runtime's own refusal quotes. */
export function sentHeadersOf(init: RequestInit | undefined): Headers {
  try {
    return new Headers(init?.headers);
  } catch {
    throw new TypeError("a header of the request has a name or a value no header can carry");
  }
}

/**
 * What the request authorized itself with: what follows the scheme — a bearer made from a secret, the base64 of a `Basic` one — and
 * the session token of AWS keys, whoever found them. An echo must not show it either.
 */
export function tokensSentOf(init: RequestInit | undefined): string[] {
  const headers = sentHeadersOf(init);
  const token = /^\S+\s+(.+)$/.exec(headers.get("authorization") ?? "")?.[1];
  return [token, headers.get("x-amz-security-token")].filter((one) => typeof one === "string");
}

/** One request's answer, and what the request was made of. */
export interface AnsweredRequest {
  readonly response: Response;
  readonly init: RequestInit | undefined;
  readonly sent: readonly SentSecret[];
}

/** Tells each secret what the answer says of it: a refusal that is not `isSure` to be of the credential condemns none, each is only fetched again. */
function tell({ response, init, sent }: AnsweredRequest, isSure: boolean): void {
  const isRefused = isRefusedCredential(response);
  if (!isRefused && !response.ok) return;
  const credentials = credentialsOf(sent);
  for (const one of sent) {
    const isCredential = isSure && credentials.includes(one) && isCarried(one.value, init);
    if (isRefused) (isCredential ? secretInvalidate : secretDoubted)(one.secret, one.value);
    else if (isCredential) secretAccepted(one.secret, one.value);
  }
}

/** What the judge of an answer knows besides it. */
export interface Judgement {
  /** Whether a refusal is sure to be of the credential; default: it is. */
  readonly isSure?: boolean;
  /** Values an earlier request of the same call carried. */
  readonly others?: readonly string[];
}

/** What a request carried that nobody may be shown. */
const carriedIn = (sent: readonly SentSecret[], init: RequestInit | undefined): string[] => [
  ...sent.map((one) => one.value),
  ...tokensSentOf(init),
];

/** What `send` answers to the request of `init`, made with `sent`; an error thrown in its place comes without them. */
export async function answered(
  send: () => Promise<Response>,
  init: RequestInit | undefined,
  sent: readonly SentSecret[],
): Promise<AnsweredRequest> {
  const secrets = carriedIn(sent, init);
  try {
    return { response: await send(), init, sent };
  } catch (error) {
    throw errorWithoutEchoed(error, secrets);
  }
}

/** Tells the secrets of a request what its answer says of them, and gives the answer: what it tells of an error comes back without them. */
export function judged(request: AnsweredRequest, known: Judgement = {}): Response {
  const { response, init, sent } = request;
  tell(request, known.isSure ?? true);
  const secrets = [...carriedIn(sent, init), ...(known.others ?? [])];
  return response.ok ? withoutEchoedErrors(response, secrets) : withoutEchoed(response, secrets);
}

/** `send`, telling the rotating secrets of `sent` what each answer says of them; an answer, or an error thrown in its place, comes back without them. */
export const refusalsOf =
  (send: ProviderFetch, sent: readonly SentSecret[]): ProviderFetch =>
  async (input, init) =>
    judged(await answered(() => send(input, init), init, sent));

/** The driver read in the answer that `credential` was refused (a 400 no status tells): the secret that holds it is. */
export function credentialRefused(secrets: readonly LiveSecret[], credential: string): void {
  for (const { secret } of secrets) secretInvalidate(secret satisfies Secret, credential);
}
