import type { RemoteTarget } from "../cli/remote-target.js";

/**
 * Where a call of `agboss mcp-cli --remote` goes (#1626), told to its process over the channel: a token on a command line or in an
 * environment is read by others. Said twice, so that a target lost on the way is a refusal and never a command on the project's own
 * application, which a person who named a remote does not think of.
 */
export interface CallPlace {
  /** The server was started with `--remote`. */
  readonly isRemote: boolean;
  /** The control plane and its token; `null`: the project's own application. */
  readonly remote: RemoteTarget | null;
}

export const REMOTE_MISSING = {
  code: "mcp-cli.remote-missing",
  message:
    "the server was started with --remote and the call's process was not told where: nothing was run",
};

const isText = (value: unknown): boolean => typeof value === "string" && value !== "";

/**
 * Whether what a process was sent says where its command goes: the remote it is for, or that it is for none. A remote without its
 * URL is none: the command would look for one in its options and the environment, find nothing and take the local application.
 */
export const isPlaced = ({ isRemote, remote }: Partial<CallPlace>): boolean =>
  isRemote === true
    ? isText(remote?.base) && isText(remote?.token)
    : isRemote === false && remote === null;
