import { CliError } from "../cli/errors.js";
import { shellWordOf } from "../cli/shell-quote.js";
import type { Envelope } from "./remote-answer.js";
import type { RemoteCall } from "./remote-client.js";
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

/** Whether a socket's error came before its connection was made; of a host with several addresses, that of each. */
function isBeforeConnection(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const errors: unknown = Reflect.get(cause, "errors");
  if (Array.isArray(errors) && errors.length > 0) return errors.every(isBeforeConnection);
  const code: unknown = Reflect.get(cause, "code");
  return (
    NEVER_SENT.has(code) ||
    (SOCKET_FAILURES.has(code) && Reflect.get(cause, "syscall") === "connect")
  );
}

/** Whether `fetch` failed before it sent anything: it tells the socket's error as its `cause`. */
export const wasNeverSent = (error: unknown): boolean =>
  error instanceof Error && isBeforeConnection(error.cause);

/** Whether a call may change something: a dry run is a `POST` that writes nothing. */
export const isChange = (call: RemoteCall): boolean =>
  call.method === "POST" && call.body?.dryRun !== true;

/** An option and its value as a command line takes them: a value that begins with a dash is no option of its own. */
const optionOf = (name: string, value: string): readonly string[] =>
  value.startsWith("-") ? [`--${name}=${value}`] : [`--${name}`, value];

/** The read-only command that shows what a change did, as it was called: the same remote, token source and tenant; its id last. */
function checkOf(
  target: RemoteTarget,
  { check = { command: ["pauses", "list"] }, body }: RemoteCall,
): string {
  const tenant = body?.tenantId;
  const { command, id } = check;
  return [
    "agboss",
    ...command,
    "--remote",
    target.base,
    ...target.flags,
    ...(typeof tenant === "string" ? optionOf("tenant", tenant) : []),
    // an id may come from outside: one that begins with a dash is never read as an option
    ...(id?.startsWith("-") === true ? ["--"] : []),
    ...(id === undefined ? [] : [id]),
  ]
    .map(shellWordOf)
    .join(" ");
}

/** The refusals of a server error's status that come before the application is asked: nothing was changed. */
const BEFORE_THE_CHANGE: ReadonlySet<string> = new Set([
  "control.audit-unavailable",
  "control.authentication-failed",
]);

/** Whether a failure the control plane answered may have come after the change: it says so, or it is a server error of no known place. */
export const mayHaveRun = (status: number, error: Envelope["error"]): boolean =>
  error?.mayHaveRun === true || (status >= 500 && !BEFORE_THE_CHANGE.has(error?.code ?? ""));

/** A change whose answer was lost, or was a failure that may have come after it: exit 9, and the command that shows the state. */
export const outcomeUnknown = (
  target: RemoteTarget,
  call: RemoteCall,
  what = "the control plane's answer did not arrive",
): CliError =>
  new CliError("outcome-unknown", "remote.outcome-unknown", `${what}: the change may have run`, {
    hint: "read the state before you ask again: the change was sent once and is not retried",
    nextCommand: checkOf(target, call),
  });

/** A call that surely changed nothing: it is a read, or it never left. */
export const unreachable = (): CliError =>
  new CliError("internal", "remote.unreachable", "the control plane could not be reached", {
    hint: "check --remote and the network (a port-forward, a VPN)",
  });
