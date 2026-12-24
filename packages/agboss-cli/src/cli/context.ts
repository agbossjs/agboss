import type { SupplyChainPorts } from "../supply-chain/verify-package.js";
import type { CliError } from "./errors.js";
import type { RemoteTarget } from "./remote-target.js";

/** Where a CLI call reads and writes: the process in `agboss`, buffers in tests. */
export interface CliIo {
  readonly stdout: { readonly write: (text: string) => unknown };
  readonly stderr: { readonly write: (text: string) => unknown };
  readonly env: NodeJS.ProcessEnv;
  /**
   * The process environment as the CLI was started with, a copy taken before any `.env` is merged into `env`:
   * what says which CI runs the command and why (`triggerOf`, `--affected`). The project's `.env` is a file a
   * change under review can write, so it never speaks for the trigger.
   */
  readonly trustedEnv?: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly stdinIsTTY?: boolean;
  /** The byte stream a long-lived stdio command (`agboss mcp-cli`) reads its requests from: the process's stdin; a test hands in its own. */
  readonly stdin?: NodeJS.ReadableStream;
  /** false where TypeScript is already compiled (tests); the CLI registers tsx itself by default. */
  readonly registerTypeScript?: boolean;
  /**
   * What the supply-chain stage of `gate run` reaches the world through (#1485): the registry's attestations and
   * the Sigstore trusted root. The process sets none and the stage uses the network's; a test hands in recorded ones.
   */
  readonly supplyChain?: SupplyChainPorts;
  /**
   * What a gate's notifications and the S3 period spend ledger reach the world through (#726). The process sets none
   * and they use the global `fetch`; a test hands in a recorded one.
   */
  readonly fetch?: typeof fetch;
  /**
   * The control plane every command of this call goes to (#1626): `agboss mcp-cli --remote` resolves it once, at its start, so that
   * no tool call says where it goes or as whom.
   */
  readonly remote?: RemoteTarget;
}

/** The environment the trigger of a run is read from: the process's own, never the project's `.env`. */
export const trustedEnvOf = (io: CliIo): NodeJS.ProcessEnv => io.trustedEnv ?? io.env;

/** Parsed option values by long name: a string, a boolean, or — for a `multiple` option — the strings given, in order. */
export type OptionValues = Readonly<
  Record<string, string | boolean | readonly string[] | undefined>
>;

/** Where a diagnostic goes: `mid-text` begins a dim line of its own, the terminal being anywhere in a streamed text. */
export type WarnPlace = "mid-text";

/** What a command handler gets. */
export interface CommandContext {
  readonly command: string;
  readonly values: OptionValues;
  readonly positionals: readonly string[];
  readonly json: boolean;
  readonly io: CliIo;
  /** Human output: stdout, or stderr under `--json` (stdout then carries only the envelope). */
  readonly say: (line: string) => void;
  /** Diagnostics: always stderr. */
  readonly warn: (line: string, place?: WarnPlace) => void;
  /** Tells that the control plane ran a change without its audit entry (#1626): a warning, and `auditDegraded` in the envelope. */
  readonly auditDegraded?: () => void;
}

/** What a command reports; the CLI wraps it into the JSON envelope. */
export interface CommandOutcome {
  readonly result?: unknown;
  readonly created?: readonly string[];
  readonly modified?: readonly string[];
  readonly warnings?: readonly string[];
  /** A failure the command already reported in its output (`agboss check` found problems). */
  readonly failure?: CliError;
}

export type CommandHandler = (context: CommandContext) => Promise<CommandOutcome>;

/** A string option's value; undefined when absent. */
export const textOption = (values: OptionValues, name: string): string | undefined => {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
};

/** A `multiple` option's values, in the order given; empty when it was not. */
export const listOption = (values: OptionValues, name: string): readonly string[] => {
  const value = values[name];
  return Array.isArray(value) ? (value as readonly string[]) : [];
};

/** A string option with a default in its schema (always set after parsing). */
export const requiredText = (values: OptionValues, name: string): string =>
  textOption(values, name) ?? "";

export const flagOption = (values: OptionValues, name: string): boolean => values[name] === true;

/** Load options for `loadApplicationClass`. */
export const loadOptions = (context: CommandContext): { readonly typescript?: boolean } =>
  context.io.registerTypeScript === false ? { typescript: false } : {};
