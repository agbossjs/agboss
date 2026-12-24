import { flagOption, textOption, trustedEnvOf, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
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

/** The remote the command goes to: its base and its token, after every local option has been refused. */
export async function remoteTargetOf(context: CommandContext): Promise<RemoteTarget> {
  const text = remoteUrlOf(context) ?? "";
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

/** `--token-env`, `--token-file`, `--token-stdin` and `--allow-insecure-http` as given: names and paths, never a token. */
const flagsOf = ({ values }: CommandContext): readonly CommandPart[] => [
  ...["token-env", "token-file"].map((name) => [name, textOption(values, name)] as const),
  ...["token-stdin", "allow-insecure-http"].map(
    (name) => [name, flagOption(values, name)] as const,
  ),
];

/**
 * The `--remote` of the command as given, to repeat in the command that follows (`--remote https://… --token-env X`); under
 * `mcp-cli --remote` the server's own, which no call names. None when it was not an option: the environment that named the
 * remote names it again. Never a token: its variable or file.
 */
export function remotePartsOf(context: CommandContext): readonly CommandPart[] {
  const { remote } = context.io;
  if (remote !== undefined) return [["remote", remote.base], ...remote.flags];
  const url = textOption(context.values, "remote");
  return url === undefined ? [] : [["remote", url], ...flagsOf(context)];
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
