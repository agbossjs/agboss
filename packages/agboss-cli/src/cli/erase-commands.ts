/** `agboss erase tenant | owner | thread` (#1471, #1453 decisions 25, 46, 53, 59, 78): erasure by key behind the cancel fence, one command of subcommands. */
import type { CommandSpec, ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text, type OptionSpec } from "./options.js";

const TENANT = text("tenant", "<id>", "the tenant (the default tenant when none is named)");

/** What a call that erases takes: a dry run, or the confirmation a non-interactive call needs. */
const CONFIRM: readonly OptionSpec[] = [
  flag("dry-run", "show what the selector reaches and change nothing: no job, no block"),
  text(
    "confirm",
    "<selector>",
    "the selector as it is printed by --dry-run (tenant:<id>, owner:<tenant>/<id>, thread:<tenant>/<id>): required when stdin is not a terminal (or --yes)",
  ),
  flag("yes", "erase without asking: for a call whose selector was already read with --dry-run"),
  flag(
    "abandon-undo",
    "go on when an undo has not drained in time: the report lists the trees whose undo was left",
  ),
  text("undo-drain-timeout", "<seconds>", "how long live trees may take to cancel and undo", {
    default: "30",
  }),
  APPLICATION,
  ...PROFILE_OPTIONS,
];

/** What an erasure ends with. */
const USAGE_EXIT: ExitCodeDoc = {
  code: 2,
  meaning:
    "usage, or an erasure with neither --dry-run nor --confirm/--yes (usage.confirmation-required)",
};

const UNKNOWN_JOB_EXIT: ExitCodeDoc = {
  code: 3,
  meaning: "no erasure request has this id (erase.unknown-job)",
};

const EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  USAGE_EXIT,
  {
    code: 4,
    meaning:
      "conflict: an undo did not drain in time (erase.blocked-by-undo): the block stays, nothing was erased; call again with --abandon-undo to go on",
  },
];

const LEAF = {
  category: "Runtime & Operations",
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "writes-store",
  interactive: "headless",
  exitCodes: EXITS,
  seeAlso: ["agboss holds list"],
} as const;

const JOB = {
  ...LEAF,
  options: [] as OptionSpec[],
};

export const ERASE_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "Erases a person's data by key behind the cancel fence: a whole tenant, one owner of a tenant, or one thread of a tenant. Every request is a durable job: new starts for the selector are refused, live executions are cancelled and their undo drained, every tree is marked erased for good (no instance writes for it afterwards) and then every store executes its data map. The report says what was erased by store, what was kept and why, and what is out of reach (the tracing backend, logs, backups, eval cases in git). An owner's erasure does not select the traces the owner left as an actor in other owners' executions: the report says so.",
  summary:
    "erase a tenant's, an owner's or a thread's data behind the cancel fence, and report what was erased, kept and out of reach (tenant, owner, thread)",
  usage: "agboss erase <tenant|owner|thread|status|cancel> [options]",
  positionals: "tenant | owner | thread | status <jobId> | cancel <jobId>",
  options: [],
  subcommands: {
    status: {
      ...JOB,
      mutates: "read-only",
      positionals: "<jobId>",
      summary: "show where an erasure request is, by its job id",
      usage: "agboss erase status <jobId> [--profile <list>] [--application <path>]",
      options: [APPLICATION, ...PROFILE_OPTIONS],
      description:
        "Shows an erasure request by the id its report carried: the final report once it completed, its progress otherwise (blocked, erasing, cancelled). Changes nothing. An id no request has is erase.unknown-job.",
      examples: [{ command: "agboss erase status 0c1f2e --json" }],
      exitCodes: [EXIT.ok, USAGE_EXIT, UNKNOWN_JOB_EXIT],
    },
    cancel: {
      ...JOB,
      positionals: "<jobId>",
      summary: "call off an erasure request that is still in phase 1 (blocked)",
      usage:
        "agboss erase cancel <jobId> (--dry-run | --yes) [--profile <list>] [--application <path>]",
      options: [
        flag("dry-run", "show the request and change nothing"),
        flag("yes", "cancel without asking: required where stdin is not a terminal"),
        APPLICATION,
        ...PROFILE_OPTIONS,
      ],
      description:
        "Atomically cancels a request that is still blocked (for instance blocked-by-undo, or made by mistake) and releases its block, so new starts for the selector are accepted again; the trees it already cancelled stay cancelled. Once phase 2 began (erased_at is irreversible) or after completion it fails closed: erase.cannot-cancel.",
      examples: [
        { command: "agboss erase cancel 0c1f2e --dry-run --json" },
        { command: "agboss erase cancel 0c1f2e --yes --json" },
      ],
      exitCodes: [
        EXIT.ok,
        USAGE_EXIT,
        UNKNOWN_JOB_EXIT,
        {
          code: 4,
          meaning: "conflict: the request is past phase 1 (erase.cannot-cancel); nothing changed",
        },
      ],
    },
    tenant: {
      ...LEAF,
      summary: "erase everything a tenant holds",
      usage:
        "agboss erase tenant --tenant <id> (--dry-run | --confirm tenant:<id> | --yes) [--abandon-undo] [--profile <list>] [--application <path>]",
      options: [TENANT, ...CONFIRM],
      description:
        "Erases every execution, thread, pause, file and record of the tenant, and keeps the amounts of its cost ledger. Needs --dry-run or --confirm tenant:<id> (--yes): where nobody can answer, nothing is asked (usage.confirmation-required otherwise).",
      examples: [
        {
          command: "agboss erase tenant --tenant acme --dry-run --json",
          description: "what it reaches",
        },
        { command: "agboss erase tenant --tenant acme --confirm tenant:acme --json" },
      ],
    },
    owner: {
      ...LEAF,
      summary:
        "erase what one owner of a tenant holds: the threads that owner holds and everything under them",
      usage:
        "agboss erase owner --tenant <id> --owner <id> (--dry-run | --confirm owner:<tenant>/<id> | --yes) [--abandon-undo] [--profile <list>] [--application <path>]",
      options: [TENANT, text("owner", "<id>", "the owner whose data is erased"), ...CONFIRM],
      description:
        "Erases the threads the owner holds and everything under them. An execution without an owner is erased by thread or tenant only; an owner nobody knows is a report of zeros. Identities the owner left as an actor in other owners' executions are not selected: the report says so and names the actor selector.",
      examples: [
        { command: "agboss erase owner --tenant acme --owner u-42 --dry-run --json" },
        {
          command: "agboss erase owner --tenant acme --owner u-42 --confirm owner:acme/u-42 --json",
        },
      ],
    },
    thread: {
      ...LEAF,
      summary: "erase one thread of a tenant and everything under it",
      usage:
        "agboss erase thread --tenant <id> --thread <id> (--dry-run | --confirm thread:<tenant>/<id> | --yes) [--abandon-undo] [--profile <list>] [--application <path>]",
      options: [TENANT, text("thread", "<id>", "the thread to erase"), ...CONFIRM],
      description:
        "Erases the thread's executions, records, pauses and files. Deleting the thread's owner tombstone lets its id be reused.",
      examples: [
        { command: "agboss erase thread --tenant acme --thread t-1 --dry-run --json" },
        {
          command:
            "agboss erase thread --tenant acme --thread t-1 --confirm thread:acme/t-1 --json",
        },
      ],
    },
  },
};
