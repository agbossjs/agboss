/** `agboss schedules list | pause | resume | trigger` (#1615): the application's `@Schedule`s, one command of subcommands. */
import type { CommandSpec, ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { ACTOR, ALL_TENANTS, ORG, REMOTE_OPTIONS, TENANT, YES } from "./operator-options.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text, type OptionSpec } from "./options.js";

const BASE: readonly OptionSpec[] = [APPLICATION, ...PROFILE_OPTIONS, ...REMOTE_OPTIONS];

/** What every change takes beside its own. */
const CHANGE: readonly OptionSpec[] = [
  TENANT,
  flag(
    "dry-run",
    "show the schedule and whether the call would change anything, and change nothing",
  ),
  YES,
  ACTOR,
  ORG,
  ...BASE,
];

const CHANGE_USAGE =
  "(--dry-run | --yes) [--tenant <id>] [--actor <id> [--org <orgId>]] [--profile <list>] [--application <path>]";

const exits = (...codes: readonly string[]): readonly [ExitCodeDoc, ...ExitCodeDoc[]] => [
  EXIT.ok,
  {
    code: 2,
    meaning:
      "usage, an unknown schedule (schedule.unknown), or a change with neither --dry-run nor --yes (usage.confirmation-required)",
  },
  { code: 4, meaning: `conflict: ${codes.join(", ")} (this call changed nothing)` },
  EXIT.outcomeUnknown,
];

export const SCHEDULES_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "The schedules of the application (@Schedule) as its store has them. list shows each with its tenant, cadence, next slot, last fire and what keeps it from firing; pause stops one until it is resumed, through restarts and deployments; resume lifts the pause; trigger starts a run now, beside the slots. A change names one schedule within one tenant and needs --dry-run (shows, changes nothing) or --yes: where nobody can answer, nothing is asked.",
  summary:
    "the application's schedules: listed (list), stopped until further notice (pause), let go again (resume), or run once now (trigger)",
  usage: "agboss schedules <list|pause|resume|trigger> [name] [options]",
  positionals: "list | pause <name> | resume <name> | trigger <name>",
  options: [],
  subcommands: {
    list: {
      category: "Runtime & Operations",
      summary:
        "the tenant's schedules by name: cadence, next slot, last fire, the run that is going, and whether it is paused, disabled, erased or without a slot to come",
      usage:
        "agboss schedules list [--tenant <id> | --all-tenants] [--profile <list>] [--application <path>]",
      options: [TENANT, ALL_TENANTS, ...BASE],
      description:
        "Lists the schedules of the tenant (or of every tenant) as the store has them: one that no worker has declared yet is not there. With --json the result is { items }, each as app.listSchedules answers it. Changes nothing.",
      examples: [
        { command: "agboss schedules list --all-tenants --json" },
        { command: "agboss schedules list --tenant acme" },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage],
      seeAlso: ["agboss schedules pause", "agboss schedules trigger"],
    },
    pause: {
      category: "Runtime & Operations",
      summary:
        "stop the schedule until agboss schedules resume, through restarts and deployments; a run that was started goes on",
      usage: `agboss schedules pause <name> [--reason <text>] ${CHANGE_USAGE}`,
      positionals: "<name>",
      options: [
        text(
          "reason",
          "<text>",
          "why, as the listing shows it (masked by the PII policies of the workflow it starts)",
        ),
        ...CHANGE,
      ],
      description:
        "Pauses one schedule: no slot of it fires until it is resumed. A run that was started goes on; one that is being started now may still begin. Paused already, it takes the new --reason for the old one, or none. Changes the store, so it needs --dry-run or --yes (usage.confirmation-required otherwise).",
      examples: [
        { command: "agboss schedules pause morning-digest-schedule --dry-run --json" },
        {
          command:
            "agboss schedules pause morning-digest-schedule --reason stock-take --actor sre-oncall --yes --json",
        },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-store",
      interactive: "headless",
      exitCodes: exits("schedule.tenant-erased", "schedule.reason-not-maskable"),
      seeAlso: ["agboss schedules resume", "agboss schedules list"],
    },
    resume: {
      category: "Runtime & Operations",
      summary:
        "lift the pause of the schedule: the slots that came due meanwhile are passed over, or the latest fires now with --catch-up",
      usage: `agboss schedules resume <name> [--catch-up] ${CHANGE_USAGE}`,
      positionals: "<name>",
      options: [
        flag(
          "catch-up",
          "fire the latest slot that came due during the pause now, once, whatever its age (default: none of them)",
        ),
        ...CHANGE,
      ],
      description:
        "Lifts the pause of one schedule; one that is not paused stays as it is. Changes the store, so it needs --dry-run or --yes (usage.confirmation-required otherwise).",
      examples: [
        { command: "agboss schedules resume morning-digest-schedule --dry-run --json" },
        { command: "agboss schedules resume morning-digest-schedule --catch-up --yes --json" },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-store",
      interactive: "headless",
      exitCodes: exits("schedule.tenant-erased"),
      seeAlso: ["agboss schedules pause", "agboss schedules list"],
    },
    trigger: {
      category: "Runtime & Operations",
      summary:
        "start a run of the schedule now, beside its slots: queued for a worker, also during a pause and outside its calendar",
      usage: `agboss schedules trigger <name> [--idempotency-key <key>] ${CHANGE_USAGE}`,
      positionals: "<name>",
      options: [
        text(
          "idempotency-key",
          "<key>",
          "a key of your own that makes the call safe to repeat: asked again under it, the same schedule answers the first run; without one each call starts a run",
        ),
        ...CHANGE,
      ],
      description:
        "Queues a run of one schedule: a worker of the application takes it, this command runs nothing. The input is made by the build that is asked, with tick.isManual. The result has the run as execution: { executionId, threadId, status, deduplicated }. When the answer is lost (exit 1 or 9), repeat the call under the same --idempotency-key; without one a second call is a second run. The run costs what the workflow costs. Needs --dry-run or --yes (usage.confirmation-required otherwise).",
      examples: [
        { command: "agboss schedules trigger morning-digest-schedule --dry-run --json" },
        {
          command:
            "agboss schedules trigger morning-digest-schedule --idempotency-key digest-of-28-december --yes --json",
        },
      ],
      layer: "operations",
      cost: "llm",
      network: "optional",
      mutates: "writes-external",
      interactive: "headless",
      exitCodes: exits(
        "schedule.disabled",
        "schedule.not-declared",
        "schedule.tenant-erased",
        "schedule.key-taken",
      ),
      seeAlso: ["agboss schedules list", "agboss executions get"],
    },
  },
};
