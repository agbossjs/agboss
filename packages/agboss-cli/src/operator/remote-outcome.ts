import { CliError } from "../cli/errors.js";
import { shellWordOf } from "../cli/shell-quote.js";
import type { RemoteCall } from "./remote-client.js";
import type { RemoteTarget } from "./remote-options.js";

/**
 * What a call to the control plane that brought no answer comes to (#1626, ADR-0047): a change that may have reached it is of
 * unknown outcome — never "could not be reached", never asked again by itself — and only one that surely did not is unreachable.
 */

/** The failures of a connection that was never made: nothing of the request was sent. */
const NEVER_SENT: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/** Whether `fetch` failed before it sent anything: it tells the socket's error as its `cause`. */
export const wasNeverSent = (error: unknown): boolean =>
  error instanceof Error &&
  typeof error.cause === "object" &&
  error.cause !== null &&
  NEVER_SENT.has(Reflect.get(error.cause, "code"));

/** Whether a call may change something: a dry run is a `POST` that writes nothing. */
export const isChange = (call: RemoteCall): boolean =>
  call.method === "POST" && call.body?.dryRun !== true;

/** The read-only command that shows what a change did, as it was called: the same remote, token source and tenant. */
function checkOf(target: RemoteTarget, call: RemoteCall): string {
  const tenant = call.body?.tenantId;
  return [
    "agboss",
    ...(call.check ?? ["pauses", "list"]),
    "--remote",
    target.base,
    ...target.flags,
    ...(typeof tenant === "string" ? ["--tenant", tenant] : []),
  ]
    .map(shellWordOf)
    .join(" ");
}

/** A change whose answer was lost: exit 9, and the command that shows the state. */
export const outcomeUnknown = (target: RemoteTarget, call: RemoteCall): CliError =>
  new CliError(
    "outcome-unknown",
    "remote.outcome-unknown",
    "the control plane's answer did not arrive: the change may have run",
    {
      hint: "read the state before you ask again: the change was sent once and is not retried",
      nextCommand: checkOf(target, call),
    },
  );

/** A call that surely changed nothing: it is a read, or it never left. */
export const unreachable = (): CliError =>
  new CliError("internal", "remote.unreachable", "the control plane could not be reached", {
    hint: "check --remote and the network (a port-forward, a VPN)",
  });
