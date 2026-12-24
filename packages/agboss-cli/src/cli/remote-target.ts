import type { CommandPart } from "./command-line.js";

/** Where a command goes with `--remote` and who it says it is (#1626). */
export interface RemoteTarget {
  /** The control plane's base URL, without a trailing slash. */
  readonly base: string;
  readonly token: string;
  /** The options that said where the token is and what is allowed, as given: a command to run next repeats them. */
  readonly flags: readonly CommandPart[];
}
