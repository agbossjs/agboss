import type { CliCode } from "./cli-codes.js";
import type { CliErrorKind } from "./errors.js";

/** The rows of one kind as codes: the code, what it means and, when there is one, the fix. */
export const codesOf = (
  kind: CliErrorKind,
  rows: readonly (readonly [string, string, string?])[],
): readonly CliCode[] =>
  rows.map(([code, means, fix]) => ({ code, kind, means, ...(fix === undefined ? {} : { fix }) }));

/** The failures of a command on a remote control plane (#1626). */
export const REMOTE_CODES: readonly CliCode[] = [
  ...codesOf("usage", [
    [
      "remote.url-invalid",
      "--remote is not an http(s) URL, or holds a credential, a query or a fragment",
      "agboss health --remote https://agents.acme.internal; the token goes by --token-env, --token-file or --token-stdin",
    ],
    [
      "remote.insecure-url",
      "--remote is plain http to a host that is not this machine: the token would travel in the clear",
      "use https, or --allow-insecure-http on a private network",
    ],
    [
      "remote.local-option-unsupported",
      "--profile, --application or --ephemeral boot a local application: a remote call has none",
      "drop it, or drop --remote",
    ],
    [
      "remote.token-missing",
      "no bearer token for the control plane",
      "set AGBOSS_REMOTE_TOKEN (or the variable --token-env names), or pass --token-file or --token-stdin",
    ],
    [
      "remote.token-ambiguous",
      "more than one of --token-env, --token-file and --token-stdin was given",
    ],
    ["remote.token-invalid", "the token is not a bearer token: printable characters, no spaces"],
    [
      "remote.token-file-unsafe",
      "--token-file is not a regular file, or others than its owner can read it",
      "chmod 600 the file",
    ],
    [
      "remote.unauthenticated",
      "the control plane did not accept the token",
      "check AGBOSS_REMOTE_TOKEN: it may have expired or be for another instance",
    ],
    [
      "remote.forbidden",
      "the token's role or tenants do not reach what was asked",
      "ask for a token whose roles and tenants do",
    ],
    [
      "control.capability-forbidden",
      "the token lacks what the call needs (a pause's id needs the role operator or admin, --any-assignee the grant override-assignee)",
    ],
    [
      "control.actor-mismatch",
      "--actor is not the identity of the token: remotely the actor is always the token's",
    ],
    [
      "remote.owner-unsupported",
      "--owner is not taken remotely: a pause is changed as the operator the token names",
      "drop --owner",
    ],
    [
      "remote.command-unsupported",
      "the command never goes to a remote control plane and a remote is named (AGBOSS_REMOTE_URL)",
      "unset AGBOSS_REMOTE_URL to run it on this project's application",
    ],
    [
      "remote.option-unsupported",
      "the option is one the control plane does not take (executions watch --no-follow, an override of a pause's assignees)",
      "drop it — the message names what to use instead, where there is something — or run the command where the application is",
    ],
    ["remote.request-invalid", "the control plane found the request not valid"],
  ]),
  ...codesOf("conflict", [
    [
      "remote.rate-limited",
      "the control plane's rate limit for this token is spent",
      "retry after a moment",
    ],
    ["remote.refused", "the control plane refused the request: details.code names why"],
  ]),
  ...codesOf("internal", [
    [
      "remote.unreachable",
      "the control plane could not be reached",
      "check --remote and the network (a port-forward, a VPN)",
    ],
    [
      "remote.answer-too-large",
      "the control plane's answer was over the bound or did not arrive in time",
    ],
    [
      "remote.stream-broken",
      "a streamed answer (an export, a watch) broke before its end: no file is left that looks whole",
      "run it again; for a watch the nextCommand goes on after the last event",
    ],
    ["remote.server-error", "the control plane failed to answer: its own logs say why"],
    [
      "remote.audit-unavailable",
      "the control plane could not write the audit entry of the change, so nothing was changed",
      "see to the instance's Logger; threads stop, pause and cancel run without it",
    ],
  ]),
  ...codesOf("outcome-unknown", [
    [
      "remote.outcome-unknown",
      "a change was sent to the control plane and its answer was lost: it may have run, and it is not retried",
      "read the state with the nextCommand first: steering and feedback are recorded again when asked twice",
    ],
  ]),
];
