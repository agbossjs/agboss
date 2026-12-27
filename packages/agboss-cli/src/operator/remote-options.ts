import { flagOption, textOption, trustedEnvOf, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import type { RemoteTarget } from "../cli/remote-target.js";
import type { CommandPart } from "../cli/command-line.js";
import { remoteTokenOf } from "./token-source.js";

/**
 * `--remote <url>` (#1626): where an operator command goes instead of the project's own application — the control plane of a
 * running instance. It needs no project files and no database credentials; a token says who calls. The URL must be
 * `https` unless it names this machine (a `kubectl port-forward`) or `--allow-insecure-http` says it is meant: a token
 * is never sent in the clear to a host that is not loopback without being asked to.
 */

const DEFAULT_ROUTE = "/control/v1";
const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** What `--remote` has no use for: they say which application to boot, and there is none. */
const LOCAL_ONLY = ["profile", "application", "ephemeral"] as const;

export type { RemoteTarget };

const refusal = (code: string, message: string, hint?: string): CliError =>
  new CliError("usage", code, message, hint === undefined ? {} : { hint });

/** The URL asked for: the call's own remote (`mcp-cli --remote`), `--remote`, else `AGBOSS_REMOTE_URL`; `undefined` for a local command. */
export const remoteUrlOf = (context: CommandContext): string | undefined => {
  const given =
    context.io.remote?.base ??
    textOption(context.values, "remote") ??
    trustedEnvOf(context.io).AGBOSS_REMOTE_URL;
  return given === undefined || given === "" ? undefined : given;
};

/** Whether the command goes to a remote control plane. */
export const isRemote = (context: CommandContext): boolean => remoteUrlOf(context) !== undefined;

/** An http(s) URL, or nothing. */
function httpUrlOf(text: string): URL | undefined {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : undefined;
}

/** The control plane's base of a URL; a usage error for one that is not safe or not a base. */
export function baseOf(text: string, isInsecureAllowed: boolean): string {
  const url = httpUrlOf(text);
  if (url === undefined)
    throw refusal(
      "remote.url-invalid",
      "--remote is an http(s) URL, such as https://agents.acme.internal",
    );
  if ([url.username, url.password, url.search, url.hash].some((part) => part !== ""))
    throw refusal(
      "remote.url-invalid",
      "--remote has no credentials, query or fragment: the token goes by --token-env, --token-file or --token-stdin",
    );
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname) && !isInsecureAllowed)
    throw refusal(
      "remote.insecure-url",
      "--remote is plain http to a host that is not this machine: the token would travel in the clear",
      "use https, or --allow-insecure-http if the network is private",
    );
  const path = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${path.endsWith(DEFAULT_ROUTE) ? path : `${path}${DEFAULT_ROUTE}`}`;
}

/** The name of an environment variable. */
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * Refuses, repeating neither, a remote's URL that is no safe base (it may hold credentials, by `--remote` or by
 * `AGBOSS_REMOTE_URL`) and a `--token-env` that is no variable's name (it may be the token). Every command that may go remote
 * is asked this before it runs: a refusal of its own suggests the next command with the options given.
 */
export function assertRemoteSafe(context: CommandContext): void {
  const variable = textOption(context.values, "token-env");
  if (variable !== undefined && !VARIABLE.test(variable))
    throw usageError(
      context.command,
      "usage.option-value",
      "option --token-env takes the name of the variable that holds the token, never the token",
    );
  // `mcp-cli` goes only where its own `--remote` says: a variable that it ignores must not keep it from starting
  const isServer = context.command === "mcp-cli";
  const url = isServer ? textOption(context.values, "remote") : remoteUrlOf(context);
  // the remote of `mcp-cli --remote` was checked when the server started
  if (url !== undefined && context.io.remote === undefined)
    baseOf(url, flagOption(context.values, "allow-insecure-http"));
}

/** The remote the command goes to: its base and its token, after every local option has been refused (unless `allowLocalOptions` for a hybrid command that executes locally). */
export async function remoteTargetOf(
  context: CommandContext,
  options: { readonly allowLocalOptions?: boolean } = {},
): Promise<RemoteTarget> {
  // Stryker disable next-line StringLiteral: when remoteUrlOf is undefined and io.remote is absent, baseOf rejects both "" and mutant text as remote.url-invalid
  const text = remoteUrlOf(context) ?? "";
  if (options.allowLocalOptions !== true)
    for (const name of LOCAL_ONLY) {
      const given =
        name === "ephemeral"
          ? flagOption(context.values, name)
          : textOption(context.values, name) !== undefined;
      if (given)
        throw refusal(
          "remote.local-option-unsupported",
          `--${name} says which local application to boot: a remote call has none`,
          "drop it, or drop --remote",
        );
    }
  if (context.io.remote !== undefined) return context.io.remote;
  const base = baseOf(text, flagOption(context.values, "allow-insecure-http"));
  return { base, token: await remoteTokenOf(context), flags: flagsOf(context) };
}

/** `--token-env`, `--token-file`, `--token-stdin` and `--allow-insecure-http`, those given: names and paths, never a token. */
const flagsOf = ({ values }: CommandContext): readonly CommandPart[] =>
  [
    ...["token-env", "token-file"].map((name) => [name, textOption(values, name)] as const),
    ...["token-stdin", "allow-insecure-http"].map(
      (name) => [name, flagOption(values, name)] as const,
    ),
  ].filter(([, value]) => value !== undefined && value !== false);

/** Which local application the command boots, as given. */
const applicationPartsOf = ({ values }: CommandContext): readonly CommandPart[] =>
  LOCAL_ONLY.map((name) => [
    name,
    name === "ephemeral" ? flagOption(values, name) : textOption(values, name),
  ]);

/**
 * Where the command acts, as given, to repeat in the command that follows: one that left it out would look at — or erase from —
 * another application. The local application's options, and the remote's (`--remote https://… --token-env X`); under
 * `mcp-cli --remote` the server's own, which no call names. Named by `AGBOSS_REMOTE_URL`, only the options are repeated: the
 * environment names the URL again. Never a token: its variable or file. The URL holds no secret (`assertRemoteSafe`).
 */
export function placePartsOf(context: CommandContext): readonly CommandPart[] {
  const { remote } = context.io;
  if (remote !== undefined) return [["remote", remote.base], ...remote.flags];
  return [
    ...applicationPartsOf(context),
    ["remote", textOption(context.values, "remote")],
    ...flagsOf(context),
  ];
}

/**
 * Says on stderr that a command which always acts locally ignores a set `AGBOSS_REMOTE_URL`: whoever set it may think of
 * production. `acts` is what it does instead, `hint` how to go remote. The URL is shown without its credentials, query and fragment.
 * `--quiet` drops the line, as it does every diagnostic one.
 */
export function tellIgnoredRemote(context: CommandContext, acts: string, hint = ""): void {
  const given = trustedEnvOf(context.io).AGBOSS_REMOTE_URL ?? "";
  if (given === "") return;
  const url = httpUrlOf(given);
  const shown = url === undefined ? "" : ` (${url.origin}${url.pathname})`;
  context.warn(
    `agboss ${context.command}: AGBOSS_REMOTE_URL${shown} is set and ignored: ${acts} on this project's own application${hint}`,
  );
}

/**
 * Refuses a command that never goes to a remote when one is named (by `AGBOSS_REMOTE_URL`: the option is no option of
 * these commands): it would act on the project's own application while the user thinks of production.
 */
export function refuseRemote(context: CommandContext): void {
  if (isRemote(context))
    throw new CliError(
      "usage",
      "remote.command-unsupported",
      `agboss ${context.command} does not go to a remote control plane: it acts on this project's application`,
      { hint: "unset AGBOSS_REMOTE_URL to run it locally" },
    );
}
