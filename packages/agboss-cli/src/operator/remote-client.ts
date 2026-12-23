import { CliError } from "../cli/errors.js";
import type { RemoteTarget } from "./remote-options.js";
import { operatorErrorByCode } from "./refusals.js";
import { isChange, outcomeUnknown, unreachable, wasNeverSent } from "./remote-outcome.js";

/**
 * The control plane's HTTP client (#1626): one call, its `{ ok, data }` envelope read, a refusal made the CLI's own error
 * — the exit codes of a local call — and nothing of the token, the answer's body or a network error's text in it. No redirect is
 * followed (the token would go with it), and no call is made twice.
 */

/** An ISO 8601 instant, as the control plane writes a `Date`. */
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u;
/** The fields the local calls give as a `Date`; `startedAt` and `endedAt` of a record are text in both. */
const DATE_FIELDS = /^(at|[a-z]+At|previousExpiresAt)$/u;
const TEXT_FIELDS: ReadonlySet<string> = new Set(["startedAt", "endedAt"]);

/** What `JSON.parse` revives: an instant in a field that is a `Date` locally. */
const revived = (key: string, value: unknown): unknown =>
  typeof value === "string" && INSTANT.test(value) && DATE_FIELDS.test(key) && !TEXT_FIELDS.has(key)
    ? new Date(value)
    : value;

/** One call. */
export interface RemoteCall {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly query?: Readonly<
    Record<string, string | number | boolean | readonly string[] | undefined>
  >;
  readonly body?: Readonly<Record<string, unknown>>;
  /** What `--actor` (and `--org`) said: the identity the user expects to act as. */
  readonly expectedActor?: { readonly id: string; readonly orgId?: string | undefined } | undefined;
  /** The words of the read-only command that shows what this change did, when its answer is lost. */
  readonly check?: readonly string[];
  /** A refusal of the application, told as the thread's `stop` does. */
  readonly command?: "stop";
}

interface Envelope {
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly error?: { readonly code?: string; readonly message?: string };
}

const REMOTE_CODES: ReadonlyMap<string, readonly [CliError["kind"], string]> = new Map([
  ["control.capability-forbidden", ["usage", "control.capability-forbidden"]],
  ["control.actor-mismatch", ["usage", "control.actor-mismatch"]],
  ["control.tenant-forbidden", ["usage", "remote.forbidden"]],
  ["control.forbidden", ["usage", "remote.forbidden"]],
  ["control.rate-limited", ["conflict", "remote.rate-limited"]],
  ["control.audit-unavailable", ["internal", "remote.audit-unavailable"]],
]);

/** The largest answer read: a page of records, not a store. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
/** How long a call may take at most, answer included. */
const CALL_TIMEOUT_MS = 120_000;
/** A code of the control plane or the application as a terminal may be shown it: the ones this vocabulary writes, nothing else. */
const SAFE_CODE = /^[a-z0-9][a-z0-9.-]{0,63}$/u;

/** The CLI's error for an answer that is not `200`: by the control plane's code, else by the application's, else by the status. */
export function failureOf(
  status: number,
  envelope: Envelope | undefined,
  command?: "stop",
): CliError {
  const sent = envelope?.error?.code;
  const code = typeof sent === "string" && SAFE_CODE.test(sent) ? sent : "";
  const text = `the control plane answered ${String(status)}${code === "" ? "" : ` (${code})`}`;
  const known = REMOTE_CODES.get(code);
  if (known !== undefined) return new CliError(known[0], known[1], text);
  if (status === 401)
    return new CliError(
      "usage",
      "remote.unauthenticated",
      "the control plane did not accept the token",
      {
        hint: "check AGBOSS_REMOTE_TOKEN: it may have expired or be for another instance",
      },
    );
  const application = operatorErrorByCode(code, text, command);
  if (application !== undefined) return application;
  if (status === 400) return new CliError("usage", "remote.request-invalid", text);
  if (status >= 500) return new CliError("internal", "remote.server-error", text);
  return new CliError("conflict", "remote.refused", text, { details: { status, code } });
}

/** The control plane's envelope; `undefined` for an answer that is not one. */
function envelopeOf(text: string): Envelope | undefined {
  try {
    const parsed = JSON.parse(text, revived) as Envelope | null;
    return typeof parsed?.ok === "boolean" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The control plane at a target. */
export class RemoteClient {
  constructor(
    private readonly target: RemoteTarget,
    private readonly fetchWith: typeof fetch,
  ) {}

  /** The `Response` of a call, its status not yet read. */
  async send(call: RemoteCall): Promise<Response> {
    const url = new URL(`${this.target.base}${call.path}`);
    for (const [name, value] of Object.entries(call.query ?? {}))
      for (const one of Array.isArray(value) ? value : [value])
        if (one !== undefined) url.searchParams.append(name, String(one));
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.target.token}`,
      accept: "application/json",
    };
    // every change says it is JSON, with a body even when it has nothing to say: the control plane takes no other
    const body = call.method === "POST" ? (call.body ?? {}) : call.body;
    if (body !== undefined) headers["content-type"] = "application/json";
    if (call.expectedActor !== undefined)
      headers["x-agboss-expected-actor"] = call.expectedActor.id;
    if (call.expectedActor?.orgId !== undefined)
      headers["x-agboss-expected-org"] = call.expectedActor.orgId;
    try {
      return await this.fetchWith(url, {
        method: call.method,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      if (isChange(call) && !wasNeverSent(error)) throw outcomeUnknown(this.target, call);
      throw unreachable();
    }
  }

  /** The `data` of a call, or the error it answered. */
  async call<T>(call: RemoteCall): Promise<T> {
    const response = await this.send(call);
    const text = await boundedText(response).catch((error: unknown) => {
      throw isChange(call) ? outcomeUnknown(this.target, call) : error;
    });
    const envelope = envelopeOf(text);
    // a gateway that gave up waiting, or a page that is not the control plane's: neither says what became of the change
    const isRefusal = response.status >= 400 && response.status < 500;
    if (envelope === undefined && !isRefusal && isChange(call))
      throw outcomeUnknown(this.target, call);
    if (response.status !== 200 || envelope?.ok !== true)
      throw failureOf(response.status, envelope, call.command);
    return envelope.data as T;
  }
}

/** The answer's body as text; an answer over the bound or one that stalls is an unreachable control plane. */
async function boundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) break;
      chunks.push(chunk);
    }
  } catch {
    size = MAX_ANSWER_BYTES + 1;
  }
  if (size > MAX_ANSWER_BYTES)
    throw new CliError(
      "internal",
      "remote.answer-too-large",
      "the control plane's answer is too large or did not arrive",
    );
  return Buffer.concat(chunks).toString("utf8");
}
