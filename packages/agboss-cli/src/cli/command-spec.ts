/** What a command says of itself (#198, #1494): the schema `agboss help`, the parser and `help --json` are built from. */
import type { OptionSpec } from "./options.js";

/** The groups `agboss help` lists the commands under (#1494). */
export type TopCategory =
  | "Scaffolding"
  | "Language & Verification"
  | "Testing & Eval"
  | "Trust & Governance"
  | "Runtime & Operations";

/** The groups `agboss help eval` lists the verbs of `eval` under. */
export type EvalCategory =
  | "Inspect & Plan"
  | "Run & Compare"
  | "Bootstrap & Review"
  | "Judges & Calibration"
  | "Production Flywheel"
  | "Maintenance";

export type Category = TopCategory | EvalCategory;

/** The layer of #1464 a command belongs to, or the kind of work it does when it is no layer. */
export type CommandLayer =
  "language" | "compatibility" | "project-gate" | "eval" | "scaffold" | "runtime" | "operations";

/** One exit code a command can end with, and what it means for this command (#1480's table, a subset of 0-10). */
export interface ExitCodeDoc {
  readonly code: number;
  readonly meaning: string;
}

/** One example: a command line that must parse (a CI test runs each through `parseCommand`). */
export interface CommandExample {
  readonly command: string;
  readonly description?: string;
}

/** What an agent needs to choose and run a command without guessing: every field is required (#1494). */
export interface CommandDoc {
  /** Preconditions, side effects and defaults: what the summary leaves out. */
  readonly description: string;
  /** Copyable command lines, at least one; a headless-capable command has one with `--json`. */
  readonly examples: readonly [CommandExample, ...CommandExample[]];
  readonly layer: CommandLayer;
  /** `llm`: the command may call a model and spend money. */
  readonly cost: "free" | "llm";
  readonly network: "offline" | "optional" | "online";
  readonly mutates:
    "read-only" | "writes-repo" | "writes-state" | "writes-store" | "writes-external";
  /** `tty-required`: a person at a terminal; `tty-optional`: asks where there is one; `headless`: never asks. */
  readonly interactive: "headless" | "tty-optional" | "tty-required";
  /** A hardware-key touch is needed (in a project that requires one): refused at once where nobody can touch it. */
  readonly humanOnly?: boolean;
  /** Runs the project's application on this machine even with `--remote`, so `mcp-cli --remote` does not offer it. */
  readonly executesLocally?: boolean;
  readonly exitCodes: readonly [ExitCodeDoc, ...ExitCodeDoc[]];
  readonly environmentVariables?: readonly {
    readonly name: string;
    readonly description: string;
  }[];
  /** Related commands, as `agboss …` lines. */
  readonly seeAlso?: readonly string[];
}

/** What every command, a leaf or a group, says of itself. */
interface CommandCore {
  readonly category: Category;
  readonly summary: string;
  /** What the positional arguments are, for help; none = the command takes none. */
  readonly positionals?: string;
  readonly usage: string;
  readonly options: readonly OptionSpec[];
}

/** A command that runs: all of `CommandDoc` is required. */
export interface LeafCommandSpec extends CommandCore, CommandDoc {
  readonly subcommands?: undefined;
}

/**
 * A command made of subcommands (#396: `agboss eval run | show`): each its own leaf schema, chosen by
 * the first argument; the command itself then takes no options of its own and has no handler of its own.
 */
export interface GroupCommandSpec extends CommandCore {
  readonly description: string;
  readonly subcommands: Readonly<Record<string, LeafCommandSpec>>;
}

export type CommandSpec = LeafCommandSpec | GroupCommandSpec;

/** One exit code of #1480's table, as a command lists it (`exitCodes`): pick the ones it can end with. */
export const EXIT = {
  ok: { code: 0, meaning: "ok" },
  internal: { code: 1, meaning: "an unexpected error (a bug: --debug prints the stack)" },
  usage: { code: 2, meaning: "a usage error: an unknown or missing option or argument" },
  language: { code: 3, meaning: "language: the source breaks a rule (agboss check)" },
  conflict: { code: 4, meaning: "conflict: a file the command would write already exists" },
  quality: { code: 5, meaning: "quality: an eval case regressed against its baseline" },
  compatibility: {
    code: 6,
    meaning: "compatibility: a contract no longer fits another build (check --against)",
  },
  gate: {
    code: 7,
    meaning: "project gate: gates.yaml or the repository says no (gate check, gate run)",
  },
  blocked: {
    code: 8,
    meaning: "eval blocked: a judge, a budget, a holdout or a simulator stopped it",
  },
  outcomeUnknown: {
    code: 9,
    meaning:
      "outcome unknown: remote.outcome-unknown, a change sent with --remote whose answer was lost — it may have run (nextCommand reads the state)",
  },
  unverified: {
    code: 10,
    meaning:
      "unverified: no rule is broken, but the manifests leave open something a rule needs (deploy check)",
  },
} as const satisfies Record<string, ExitCodeDoc>;
