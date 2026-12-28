import { CliError } from "../cli/errors.js";
import { commandLineOf } from "../cli/command-line.js";
import type { Envelope } from "./remote-answer.js";
import type { CommandWords, RemoteCall } from "./remote-client.js";
import type { RemoteTarget } from "./remote-options.js";

/**
 * What a call to the control plane that brought no answer comes to (#1626, ADR-0047): a change that may have reached it is of
 * unknown outcome — never "could not be reached", never asked again by itself — and only one that surely did not is unreachable.
 */

/** The failures of a socket that tell a connection never made from one lost while in use: by what the socket was doing. */
const SOCKET_FAILURES: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

/** The failures that only come before a connection is made: nothing of the request was sent. */
const NEVER_SENT: ReadonlySet<unknown> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

import { walkErrors } from "@agboss/core/internal";

function hasNestedErrors(entry: object): boolean | "threw" {
  try {
    const inner: unknown = Reflect.get(entry, "errors");
    return Array.isArray(inner) && inner.length > 0;
  } catch {
    return "threw";
  }
}

const isValidLeaf = (entry: unknown): entry is object =>
  typeof entry === "object" && entry !== null;

/** Whether a socket's error came before its connection was made; of a host with several addresses, that of each. */
function isBeforeConnection(cause: unknown): boolean {
  if (!isValidLeaf(cause)) return false;
  const walk = walkErrors(cause, { includeErrors: true, anyObject: true, followCause: false });
  if (!walk.complete || walk.threw || walk.sawNonObject) return false;
  const leaves: object[] = [];
  for (const entry of walk.entries) {
    if (!isValidLeaf(entry))
      // Stryker disable next-line BooleanLiteral: unreachable; walkErrors only yields non-null objects
      return false;
    const nested = hasNestedErrors(entry);
    if (nested === "threw") return false;
    if (!nested) leaves.push(entry);
  }
  return leaves.length > 0 && leaves.every(isSingleBeforeConnection);
}

function isSingleBeforeConnection(cause: object): boolean {
  try {
    const code: unknown = Reflect.get(cause, "code");
    return (
      NEVER_SENT.has(code) ||
      (SOCKET_FAILURES.has(code) && Reflect.get(cause, "syscall") === "connect")
    );
  } catch {
    return false;
  }
}

/** Whether `fetch` failed before it sent anything: it tells the socket's error as its `cause`. */
export const wasNeverSent = (error: unknown): boolean =>
  error instanceof Error && isBeforeConnection(error.cause);

/** Whether a call may change something: a dry run is a `POST` that writes nothing. */
export const isChange = (call: RemoteCall): boolean =>
  call.method === "POST" && call.isRead !== true && call.body?.dryRun !== true;

/** An `agboss` command line on the same remote, by the same token source and within the tenant; the id it is for comes last. */
export const commandOf = (
  target: RemoteTarget,
  { command, options = [], id }: CommandWords,
  tenant: unknown,
): string =>
  commandLineOf(command, [
    ...options,
    ["remote", target.base],
    ...target.flags,
    ["tenant", typeof tenant === "string" ? tenant : undefined],
    ...(id === undefined ? [] : [id]),
  ]);

/** The command to run after a change of unknown outcome: the change again when its key makes that safe, else the read-only one that shows what it did. */
const nextOf = (target: RemoteTarget, { repeat, check, body }: RemoteCall): string =>
  commandOf(target, repeat ?? check ?? { command: "pauses list" }, body?.tenantId);

/** The refusals of a server error's status that come before the application is asked: nothing was changed. */
const BEFORE_THE_CHANGE: ReadonlySet<string> = new Set([
  "control.audit-unavailable",
  "control.authentication-failed",
]);

/** Whether a failure the control plane answered may have come after the change: it says so, or it is a server error of no known place. */
export const mayHaveRun = (status: number, error: Envelope["error"]): boolean =>
  // Stryker disable next-line StringLiteral: neither empty nor mutant text is in BEFORE_THE_CHANGE
  error?.mayHaveRun === true || (status >= 500 && !BEFORE_THE_CHANGE.has(error?.code ?? ""));

const READ_FIRST =
  "read the state before you ask again: the change was sent once and is not retried";
const REPEAT_IT =
  "run the command below: under its key it goes on within the same limits, or gives the report; while the host still ends the first call the key is in use, then try again";

/** A change whose answer was lost, or was a failure that may have come after it: exit 9, and the command to run next. */
export const outcomeUnknown = (
  target: RemoteTarget,
  call: RemoteCall,
  what = "the control plane's answer did not arrive",
): CliError =>
  new CliError("outcome-unknown", "remote.outcome-unknown", `${what}: the change may have run`, {
    hint: call.repeat === undefined ? READ_FIRST : REPEAT_IT,
    nextCommand: nextOf(target, call),
  });

/** A stream that ended before it was whole: what it brought is not all there is. */
export const streamBroken = (nextCommand?: string): CliError =>
  new CliError(
    "internal",
    "remote.stream-broken",
    "the control plane's stream broke before its end: what came is not all of it",
    { hint: "run it again", ...(nextCommand === undefined ? {} : { nextCommand }) },
  );

/** A call that surely changed nothing: it is a read, or it never left. */
export const unreachable = (): CliError =>
  new CliError("internal", "remote.unreachable", "the control plane could not be reached", {
    hint: "check --remote and the network (a port-forward, a VPN)",
  });
