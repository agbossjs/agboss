import { BUILD_COMMAND } from "./build-command.js";
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE, text, DRAIN_TIMEOUT, WORKLOAD } from "./options.js";

/**
 * `agboss check`: the language (#1464), layer 1 of three — what the source alone says. A project
 * cannot switch its rules off or relax them: there is no `--strict`; a warning fails the project
 * where the gate's policy says so (`agboss gate`).
 */
export const CHECK_COMMAND: CommandSpec = {
  category: "Language & Verification",
  summary:
    "the language: assembly, graph rules, profiles, prompts — a pure function of the source, no API key (exit 3)",
  description:
    "Writes .agboss/types.d.ts, assembles the whole application (every rule of every workflow at once), checks the prompts, the profiles and the eval suites, and prints the worst-case report. The same verdict on every machine: no git, no network, no process.env. Errors fail it (exit 3), warnings never do. With --against it also compares the declared contracts with the snapshots of other builds (exit 6). With --sync-only it writes the skills and the types and checks nothing.",
  usage:
    "agboss check [--against <path>]… [--deployment <path>] [--workload <list>] [--max-db-connections <n>] [--drain-timeout <seconds>] [--stats <path> [--accept-instance-stats]] [--sync-only] [--profile <list>] [--application <path>] [--json]",
  options: [
    APPLICATION,
    text(
      "against",
      "<path>",
      "also the compatibility layer: the declared contracts against the snapshots of other builds — an agboss describe --json file, or a folder of them; repeat it for more; no store, no network (exit 6)",
      { multiple: true },
    ),
    flag(
      "sync-only",
      "write the project skills and the types, check nothing (the one command that writes the project's files)",
    ),
    text(
      "stats",
      "<path>",
      "beside each start's worst case, what ran: the p50, p95 and p99 of its active time, output tokens and spend, from an agboss executions stats file, an executions export or an eval baseline / run; without it the check reads nothing but the source",
    ),
    flag(
      "accept-instance-stats",
      "take a --stats file of agboss executions stats --remote, whose figures are one instance's and not the application's (refused without it)",
    ),
    text(
      "deployment",
      "<path>",
      "also the deployment: the Kubernetes, Cloud Run or ECS manifests of the path (a file or a folder) against the application's shutdown, probes, replicas and connection budget (exit 3 for a broken rule, 10 for what they leave open), as agboss deploy check",
    ),
    text(
      "max-db-connections",
      "<n>",
      "with --deployment: the database's max_connections, for the connection budget",
    ),
    { ...WORKLOAD, help: `with --deployment: ${WORKLOAD.help}` },
    { ...DRAIN_TIMEOUT, help: `with --deployment: ${DRAIN_TIMEOUT.help}` },
    PROFILE,
  ],
  examples: [
    { command: "agboss check --json", description: "the language's verdict, for a script" },
    {
      command: "agboss check --against snapshots/ --against ../billing/describe.json --json",
      description: "and the compatibility with the neighbours' snapshots",
    },
    {
      command: "agboss check --stats .agboss/stats.json",
      description: "the worst case of each start beside the expected p50 / p95 / p99",
    },
    {
      command: "agboss check --sync-only",
      description: "after npm install: the skills and the types",
    },
  ],
  layer: "language",
  cost: "free",
  network: "offline",
  mutates: "writes-repo",
  interactive: "headless",
  exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.compatibility, EXIT.unverified],
  seeAlso: [
    "agboss gate check <trigger>",
    "agboss deploy check <path>",
    "agboss describe",
    "agboss explain <code>",
  ],
};

/** The commands that validate or seal the application as it is (#1461 adds `build`). */
export const CHECK_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  check: CHECK_COMMAND,
  build: BUILD_COMMAND,
};
