/** `agboss experiments …` (#1665, ADR-0048): canaries, A/B splits and shadow runs of the application, one command of subcommands. */
import type { CommandSpec, ExitCodeDoc, LeafCommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { ALL_TENANTS, REMOTE_OPTIONS, TENANT } from "./operator-options.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text, type OptionSpec } from "./options.js";

const STATUSES = ["active", "promoted", "aborted", "completed"] as const;

const ID = text("id", "<id>", "the experiment, by its id (`experiments list` shows it)");
const VARIANT = text("variant", "<id>", "one variant of it, by its id");
const YES = flag("yes", "make the change: required, it moves live traffic");
const COMMON: readonly OptionSpec[] = [APPLICATION, ...PROFILE_OPTIONS, ...REMOTE_OPTIONS];

const CHANGE_EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  { code: 2, meaning: "usage, or a change without --yes (usage.confirmation-required)" },
  {
    code: 4,
    meaning:
      "conflict: the experiment or the variant is not there, is not in a state for this change, or the input is refused; nothing was written",
  },
  EXIT.outcomeUnknown,
];

const READ = {
  category: "Runtime & Operations",
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "read-only",
  interactive: "headless",
} as const;

const CHANGE = { ...READ, mutates: "writes-store", exitCodes: CHANGE_EXITS } as const;

/** A change of one experiment by its id, and of one of its variants. */
const changeOf = (
  name: string,
  {
    summary,
    description,
    options = [],
    example,
  }: {
    readonly summary: string;
    readonly description: string;
    readonly options?: readonly OptionSpec[];
    readonly example: string;
  },
): LeafCommandSpec => ({
  ...CHANGE,
  summary,
  description: `${description} Changes live traffic, so it needs --yes (usage.confirmation-required otherwise).`,
  usage: [
    "agboss",
    "experiments",
    name,
    "--id <id>",
    ...options.map((one) =>
      one.value === undefined ? `[--${one.name}]` : `[--${one.name} ${one.value}]`,
    ),
    "--yes [--profile <list>] [--application <path>] | [--remote <url>]",
  ].join(" "),
  options: [ID, ...options, YES, ...COMMON],
  examples: [
    {
      command: ["agboss", "experiments", name, "--id exp-1", `${example}--yes`, "--json"].join(" "),
    },
  ],
  seeAlso: ["agboss experiments status"],
});

const SUBCOMMANDS: Readonly<Record<string, LeafCommandSpec>> = {
  create: {
    ...CHANGE,
    summary: "create an experiment from a JSON file: it takes roots at once",
    description:
      "Reads the experiment (CreateExperimentInput, durations in milliseconds) from --file. An unknown field or a number out of its range is refused: a misspelt guardrail would guard nothing. Every profile a variant names is assembled first; when one cannot be, nothing is written. Prints what to know about it: only roots of app.enqueue take part. Changes live traffic, so it needs --yes (usage.confirmation-required otherwise).",
    usage:
      "agboss experiments create --file <experiment.json> --yes [--profile <list>] [--application <path>] | [--remote <url>]",
    options: [
      text("file", "<path>", "the experiment as JSON: CreateExperimentInput, durations in ms"),
      YES,
      ...COMMON,
    ],
    examples: [{ command: "agboss experiments create --file canary.json --yes --json" }],
    seeAlso: ["agboss experiments status", "agboss experiments gate"],
  },
  list: {
    ...READ,
    summary: "the experiments, oldest first: id, name, workflow, mode, status and shares",
    description:
      "Lists the experiments kept in the application's store, oldest first, of one workflow or status when named. Ended ones stay for retention.experiments (30 days by default).",
    usage:
      "agboss experiments list [--workflow <name>] [--status <s>] [--tenant <id> | --all-tenants] [--limit N] [--profile <list>] [--application <path>] | [--remote <url>]",
    options: [
      text("workflow", "<name>", "those of this workflow"),
      text("status", `<${STATUSES.join("|")}>`, "those in this status", { choices: STATUSES }),
      TENANT,
      ALL_TENANTS,
      text("limit", "N", "the most experiments shown (1 to 1000)", { default: "100" }),
      ...COMMON,
    ],
    examples: [{ command: "agboss experiments list --status active --json" }],
    exitCodes: [EXIT.ok, EXIT.usage],
    seeAlso: ["agboss experiments status"],
  },
  status: {
    ...READ,
    summary: "one experiment: its variants with weight and status, and what waits for a worker",
    description:
      "Shows one experiment, whether it is stale (past its maxDuration, 14 days by default), and the roots and shadows of its variants that are queued: how many, and since when the first one waits. Roots that wait while others start have no worker with the variant's build or profile.",
    usage:
      "agboss experiments status --id <id> [--profile <list>] [--application <path>] | [--remote <url>]",
    options: [ID, ...COMMON],
    examples: [{ command: "agboss experiments status --id exp-1 --json" }],
    exitCodes: [EXIT.ok, EXIT.usage, { code: 4, meaning: "conflict: no such experiment" }],
    seeAlso: ["agboss experiments gate", "agboss doctor"],
  },
  gate: {
    ...READ,
    summary: "whether a variant may be promoted, as an exit code a pipeline reads",
    description:
      "Answers from what the experiment has decided, never from a fresh look: exit 0 when the variant is marked ready to promote or is promoted, 5 when it was rolled back (by a guardrail or an operator), 8 while neither is decided. An inconclusive experiment never passes.",
    usage:
      "agboss experiments gate --id <id> --variant <id> [--profile <list>] [--application <path>] | [--remote <url>]",
    options: [ID, VARIANT, ...COMMON],
    examples: [{ command: "agboss experiments gate --id exp-1 --variant v1 --json" }],
    exitCodes: [
      { code: 0, meaning: "promote: the variant is ready to promote, or promoted" },
      EXIT.usage,
      { code: 4, meaning: "conflict: no such experiment or variant" },
      { code: 5, meaning: "rollback: the variant was aborted" },
      { code: 8, meaning: "hold: not decided yet, or inconclusive" },
    ],
    seeAlso: ["agboss experiments status", "agboss experiments promote"],
  },
  reweight: changeOf("reweight", {
    summary: "give one variant another share: slots move only to and from control",
    description:
      "Sets the share of one variant in basis points (10 000 = everything, steps of 10). A thread that has its variant keeps it.",
    options: [
      VARIANT,
      text("weight-bps", "N", "its new share in basis points: 0 to 10000, steps of 10"),
    ],
    example: "--variant v1 --weight-bps 2000 ",
  }),
  "add-variant": changeOf("add-variant", {
    summary: "add a variant to a running experiment, its share taken from control",
    description:
      "Adds a variant with the profile or the build it runs. A profile is assembled first; when it cannot be, nothing is written.",
    options: [
      VARIANT,
      text("candidate-profile", "<name>", "the profile it runs under"),
      text("build", "<id>", "the build it runs on"),
      text("weight-bps", "N", "its share in basis points: 0 to 10000, steps of 10"),
      text(
        "max-spend-usd",
        "N",
        "the most its shadows may spend; of a split it is refused while no instance runs the monitor",
      ),
    ],
    example: "--variant v2 --candidate-profile economy --weight-bps 500 ",
  }),
  step: changeOf("step", {
    summary: "move a variant to the next of its steps (stepsBps)",
    description: "Raises one variant to the next share it was created with.",
    options: [
      VARIANT,
      text("from-bps", "N", "move only while the variant still has this weight (safe retry)"),
    ],
    example: "--variant v1 ",
  }),
  promote: changeOf("promote", {
    summary: "send every root to one variant until the experiment is closed",
    description:
      "Promotes one variant and aborts the others: it takes every root until the experiment is closed. It is not the default of the code yet: deploy it as the default, then run agboss experiments close. Of a shadow mirror only the decision is kept.",
    options: [VARIANT],
    example: "--variant v1 ",
  }),
  abort: changeOf("abort", {
    summary: "abort one variant (--variant) or all: their queued roots run on control",
    description:
      "Aborts one variant, or every variant when none is named: the share goes to control, queued roots run on control, queued shadows are dropped and running ones are stopped. Started executions of a split finish on their variant.",
    options: [VARIANT],
    example: "--variant v1 ",
  }),
  close: changeOf("close", {
    summary: "end a promoted experiment once its winner is the default in code",
    description: "Ends a promoted experiment: new roots run on the code's default again.",
    example: "",
  }),
};

export const EXPERIMENTS_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "Online experiments of the application: one control and up to eight variants, by profile or by build, or shadows that change nothing. create starts one from a JSON file; list, status and gate read; reweight, add-variant, step, promote, abort and close change it, each with --yes. Only roots of app.enqueue take part.",
  summary:
    "canaries, A/B splits and shadow runs: created (create), watched (list, status, gate), moved (reweight, add-variant, step) and ended (promote, abort, close)",
  usage:
    "agboss experiments <create|list|status|gate|reweight|add-variant|step|promote|abort|close> [options]",
  positionals:
    "create | list | status | gate | reweight | add-variant | step | promote | abort | close",
  options: [],
  subcommands: SUBCOMMANDS,
};
