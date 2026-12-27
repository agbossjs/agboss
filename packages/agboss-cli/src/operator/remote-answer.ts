import { CliError } from "../cli/errors.js";
import { notKept } from "../executions-shared.js";
import { operatorErrorByCode } from "./refusals.js";
import type { RemoteCall } from "./remote-client.js";

/** An answer of the control plane (#1626): its `{ ok, data }` envelope as a local call would give it, and a refusal as the CLI's own error. */

/** An ISO 8601 instant, as the control plane writes a `Date`. */
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u;
/** The fields the local calls give as a `Date`; `startedAt` and `endedAt` of a record are text in both. */
const DATE_FIELDS =
  /^(at|[a-z]+At|previousExpiresAt|oldestQueuedAt|nextFireAt|lastFiredAt|(last|dropped)SlotAt)$/u;
const TEXT_FIELDS: ReadonlySet<string> = new Set(["startedAt", "endedAt"]);

/** What `JSON.parse` revives: an instant in a field that is a `Date` locally. */
export const revived = (key: string, value: unknown): unknown =>
  typeof value === "string" && INSTANT.test(value) && DATE_FIELDS.test(key) && !TEXT_FIELDS.has(key)
    ? new Date(value)
    : value;

export interface Envelope {
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    /** The change was asked for and failed later: it may have been made. */
    readonly mayHaveRun?: boolean;
    /** The open pauses in the way of an erasure, when the token may hold their ids. */
    readonly pauseIds?: unknown;
    /** The erasure request a failure left open, when the token may erase in its tenant: its id, the first executions it failed at and how many. */
    readonly jobId?: unknown;
    readonly executionIds?: unknown;
    readonly total?: unknown;
  };
}

const REMOTE_CODES: ReadonlyMap<string, readonly [CliError["kind"], string]> = new Map([
  ["control.capability-forbidden", ["usage", "control.capability-forbidden"]],
  ["control.actor-mismatch", ["usage", "control.actor-mismatch"]],
  ["control.tenant-forbidden", ["usage", "remote.forbidden"]],
  ["control.forbidden", ["usage", "remote.forbidden"]],
  ["control.rate-limited", ["conflict", "remote.rate-limited"]],
  ["control.audit-unavailable", ["internal", "remote.audit-unavailable"]],
]);

/** The erasure request an answer names; empty when it names none. */
export interface OpenErasure {
  readonly jobId?: string;
  readonly executionIds?: readonly string[];
  readonly total?: number;
}

/** A refusal of the application under its own code, for a command that words it itself: what a local call would have thrown. */
export class ApplicationRefusal extends Error {
  override name = "ApplicationRefusal";
  readonly jobId: string | undefined;
  readonly executionIds: readonly string[] | undefined;
  readonly total: number | undefined;
  constructor(
    readonly code: string,
    message: string,
    readonly pauseIds?: readonly string[],
    erasure: OpenErasure = {},
  ) {
    super(message);
    this.jobId = erasure.jobId;
    this.executionIds = erasure.executionIds;
    this.total = erasure.total;
  }
}

/** A list of ids an answer names; none for a caller who may not hold them, or an answer that is no list of texts. */
const idsOf = (ids: unknown): readonly string[] | undefined =>
  Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : undefined;

/** The erasure request an answer names, for a caller who may erase in its tenant. */
export function openErasureOf(envelope: Envelope | undefined): OpenErasure {
  const { jobId, executionIds, total } = envelope?.error ?? {};
  if (typeof jobId !== "string" || jobId === "") return {};
  const ids = idsOf(executionIds);
  return {
    jobId,
    ...(ids === undefined ? {} : { executionIds: ids }),
    ...(typeof total === "number" ? { total } : {}),
  };
}

/** A code of the control plane or the application as a terminal may be shown it: the ones this vocabulary writes, nothing else. */
const SAFE_CODE = /^[a-z0-9][a-z0-9.-]{0,63}$/u;

/** The code of a failure as it may be shown; empty for none. */
function codeOf(envelope: Envelope | undefined): string {
  const sent = envelope?.error?.code;
  return typeof sent === "string" && SAFE_CODE.test(sent) ? sent : "";
}

/** What the control plane answered, in words: the status and the code, nothing else of the answer. */
export function answeredOf(status: number, envelope: Envelope | undefined): string {
  const code = codeOf(envelope);
  return `the control plane answered ${String(status)}${code === "" ? "" : ` (${code})`}`;
}

/** What a status says when its code says nothing. */
function failureByStatus(status: number, code: string, text: string): CliError {
  if (status === 400) return new CliError("usage", "remote.request-invalid", text);
  if (status >= 500) return new CliError("internal", "remote.server-error", text);
  return new CliError("conflict", "remote.refused", text, { details: { status, code } });
}

const unauthenticated = (): CliError =>
  new CliError("usage", "remote.unauthenticated", "the control plane did not accept the token", {
    hint: "check AGBOSS_REMOTE_TOKEN: it may have expired or be for another instance",
  });

/** A refusal the command words itself, with the ids the answer names. */
const ownRefusalOf = (code: string, text: string, envelope: Envelope | undefined) =>
  new ApplicationRefusal(code, text, idsOf(envelope?.error?.pauseIds), openErasureOf(envelope));

/** The CLI's error for an answer that is not `200`: by the control plane's code, else by the application's, else by the status. */
export function failureOf(
  status: number,
  envelope: Envelope | undefined,
  { command, ownCodes }: Pick<RemoteCall, "command" | "ownCodes"> = {},
): Error {
  const code = codeOf(envelope);
  const text = answeredOf(status, envelope);
  const known = REMOTE_CODES.get(code);
  if (known !== undefined) return new CliError(known[0], known[1], text);
  if (status === 401) return unauthenticated();
  if (code === "records.not-kept" || code === "history.not-configured") return notKept();
  if (ownCodes?.has(code) === true) return ownRefusalOf(code, text, envelope);
  return operatorErrorByCode(code, text, command) ?? failureByStatus(status, code, text);
}

/** The control plane's envelope; `undefined` for an answer that is not one. */
export function envelopeOf(text: string): Envelope | undefined {
  // prettier-ignore
  try {
    const parsed = JSON.parse(text, revived) as Envelope | null;
    // Stryker disable next-line OptionalChaining: null.ok throws inside try/catch, which returns undefined either way
    return typeof parsed?.ok === "boolean" ? parsed : undefined;
  }
  // Stryker disable next-line BlockStatement: equivalent: an empty catch leaves the function with `undefined`, as its return does
  catch {
    return undefined;
  }
}

/** The code of a refusal that is `{ "code": … }` alone, as the event stream's are, as an envelope. */
export function bareRefusalOf(text: string): Envelope | undefined {
  // prettier-ignore
  try {
    // Stryker disable next-line OptionalChaining: null.code throws inside try/catch, which returns undefined either way
    const code: unknown = (JSON.parse(text) as { code?: unknown } | null)?.code;
    return typeof code === "string" ? { ok: false, error: { code } } : undefined;
  }
  // Stryker disable next-line BlockStatement: equivalent: an empty catch leaves the function with `undefined`, as its return does
  catch {
    return undefined;
  }
}
