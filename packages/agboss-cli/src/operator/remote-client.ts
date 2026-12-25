import type { RefusedCommand } from "./refusals.js";
import type { CommandPart } from "../cli/command-line.js";
import { CliError } from "../cli/errors.js";
import type { RemoteTarget } from "./remote-options.js";
import {
  answeredOf,
  bareRefusalOf,
  envelopeOf,
  failureOf,
  openErasureOf,
  type Envelope,
} from "./remote-answer.js";
import { IdleLimit, linesOf } from "./remote-lines.js";
import {
  isChange,
  mayHaveRun,
  outcomeUnknown,
  unreachable,
  wasNeverSent,
} from "./remote-outcome.js";

/**
 * The control plane's HTTP client (#1626): one call, its `{ ok, data }` envelope read, a refusal made the CLI's own error
 * — the exit codes of a local call — and nothing of the token, the answer's body or a network error's text in it. No redirect is
 * followed (the token would go with it), and no call is made twice.
 */

/** A command to run next: its name, its options, and the id it is for. */
export interface CommandWords {
  readonly command: string;
  readonly options?: readonly CommandPart[];
  readonly id?: string;
}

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
  /** The read-only command that shows what this change did, when its answer is lost. */
  readonly check?: CommandWords;
  /** The command that asks for this change again, when its key makes a second one the same request: named instead of `check`. */
  readonly repeat?: CommandWords;
  /** The command that words some of the application's refusals its own way. */
  readonly command?: RefusedCommand;
  /** The application's codes the command words itself: they reach it as an `ApplicationRefusal`. */
  readonly ownCodes?: ReadonlySet<string>;
  /** Those of `ownCodes` that leave a request open: with its id in the answer the outcome is known. */
  readonly openCodes?: ReadonlySet<string>;
  /** A `POST` that writes nothing in the application (the export): when its answer is lost, nothing was changed. */
  readonly isRead?: true;
}

/** The largest answer read: a page of records, not a store. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
/** How long a call may take at most, answer included. */
const CALL_TIMEOUT_MS = 120_000;

/** Where a call goes, its query written: a list as a repeated name, nothing for an absent value. */
function urlOf(target: RemoteTarget, call: RemoteCall): URL {
  // an id is percent-encoded, but "." and ".." stay what they are, and a URL resolves them away: another route would be asked
  if (
    call.path
      .split("/")
      .slice(1)
      .some((segment) => ["", ".", ".."].includes(segment))
  )
    throw new CliError(
      "usage",
      "remote.request-invalid",
      'an empty id, "." or ".." has no address on the control plane',
    );
  const url = new URL(`${target.base}${call.path}`);
  for (const [name, value] of Object.entries(call.query ?? {}))
    for (const one of [value].flat())
      if (one !== undefined) url.searchParams.append(name, String(one));
  return url;
}

/** Who calls, as whom (percent-encoded: a header holds no text outside Latin-1), and — for every change, with or without a body of its own — that it is JSON: the control plane takes no other. */
const headersOf = (
  { token }: RemoteTarget,
  { method, expectedActor }: RemoteCall,
): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  accept: "application/json",
  ...(method === "GET" ? {} : { "content-type": "application/json" }),
  ...(expectedActor === undefined
    ? {}
    : { "x-agboss-expected-actor": encodeURIComponent(expectedActor.id) }),
  ...(expectedActor?.orgId === undefined
    ? {}
    : { "x-agboss-expected-org": encodeURIComponent(expectedActor.orgId) }),
});

/** The control plane at a target. */
export class RemoteClient {
  constructor(
    readonly target: RemoteTarget,
    private readonly fetchWith: typeof fetch,
    /** Told when an answer says the change ran without its audit entry, whatever the answer is. */
    private readonly onAuditDegraded: () => void = () => undefined,
  ) {}

  /** The `Response` of a call, its status not yet read. */
  async send(
    call: RemoteCall,
    signal: AbortSignal = AbortSignal.timeout(CALL_TIMEOUT_MS),
  ): Promise<Response> {
    const url = urlOf(this.target, call);
    try {
      const response = await this.fetchWith(url, {
        method: call.method,
        headers: headersOf(this.target, call),
        redirect: "error",
        signal,
        ...(call.method === "GET" ? {} : { body: JSON.stringify(call.body ?? {}) }),
      });
      if (response.headers.get("x-agboss-audit-degraded") === "true") this.onAuditDegraded();
      return response;
    } catch (error) {
      if (isChange(call) && !wasNeverSent(error)) throw outcomeUnknown(this.target, call);
      throw unreachable();
    }
  }

  /** The `data` of a call, or the error it answered. */
  async call<T>(call: RemoteCall): Promise<T> {
    const response = await this.send(call);
    const envelope = envelopeOf(await this.#textOf(response, call));
    if (response.status !== 200 || envelope?.ok !== true)
      throw this.#failureOf(response.status, envelope, call);
    return envelope.data as T;
  }

  /**
   * The lines of a streamed answer, as they come: a stream has no longest time, only a longest silence. One that did not
   * open is the call's failure; one that breaks throws what broke it, for the caller to say what that means.
   */
  async *lines(call: RemoteCall, stop?: AbortSignal): AsyncGenerator<string> {
    const idle = new IdleLimit(CALL_TIMEOUT_MS, stop);
    try {
      const response = await this.send(call, idle.signal);
      if (response.status !== 200) {
        const text = await this.#textOf(response, call);
        throw this.#failureOf(response.status, envelopeOf(text) ?? bareRefusalOf(text), call);
      }
      yield* linesOf(response, idle, MAX_ANSWER_BYTES);
    } finally {
      idle.release();
    }
  }

  /** What an answer that is no result comes to; of a change, only a refusal says that nothing was changed. */
  #failureOf(status: number, envelope: Envelope | undefined, call: RemoteCall): Error {
    if (isChange(call)) {
      // a page that is not the control plane's says nothing of the change, unless its status is a refusal
      if (envelope === undefined && status < 400) return outcomeUnknown(this.target, call);
      if (mayHaveRun(status, envelope?.error) && !namesOpenRequest(call, envelope))
        return outcomeUnknown(this.target, call, answeredOf(status, envelope));
    }
    return failureOf(status, envelope, call);
  }

  /** The answer's text; of a change's that did not arrive whole, nothing is known. */
  async #textOf(response: Response, call: RemoteCall): Promise<string> {
    try {
      return await boundedText(response);
    } catch (error) {
      if (isChange(call)) throw outcomeUnknown(this.target, call);
      throw error;
    }
  }
}

/** Whether a change that failed on its way names the request it left open: its outcome is known then, and can be asked about. */
const namesOpenRequest = (call: RemoteCall, envelope: Envelope | undefined): boolean =>
  call.openCodes?.has(envelope?.error?.code ?? "") === true &&
  openErasureOf(envelope).jobId !== undefined;

/** The answer's body as text; an answer over the bound or one that stalls is an unreachable control plane. */
async function boundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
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
