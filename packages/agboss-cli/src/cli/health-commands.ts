/** `agboss health` and `agboss doctor` (#1624): the application's probes, and the preflight before it. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { flag, text } from "./options.js";
import { OPERATOR_BASE, OPERATOR_REMOTE } from "./operator-options.js";

export const HEALTH_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  summary:
    "the application's readiness (default) or liveness probe: healthy, degraded or unhealthy, per component",
  description:
    "Boots the application as an operator's read (it registers no build in the store, so an inspection never takes a rank) and runs checkReadiness(): every store's ping, every model provider's circuit breaker (open means degraded, never a model call) and every @HealthCheck, each under its timeout. --probe liveness runs checkLiveness(): no network, no database. Exit 0 for healthy and degraded, 4 (health.unhealthy) for unhealthy, and for degraded too with --fail-on-degraded.",
  usage:
    "agboss health [--probe <readiness|liveness>] [--fail-on-degraded] [--profile <list>] [--application <path>] [--ephemeral] | [--remote <url>] [--token-env <VAR>|--token-file <path>|--token-stdin]",
  options: [
    text("probe", "<readiness|liveness>", "which probe to run (default readiness)", {
      choices: ["readiness", "liveness"],
    }),
    flag("fail-on-degraded", "exit 4 for a degraded application too"),
    ...OPERATOR_REMOTE,
  ],
  examples: [
    { command: "agboss health --json" },
    { command: "agboss health --probe liveness --json" },
    {
      command: "agboss health --fail-on-degraded --json",
      description: "a pre-rollout gate that wants no open breaker either",
    },
  ],
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "read-only",
  interactive: "headless",
  exitCodes: [
    EXIT.ok,
    EXIT.usage,
    EXIT.language,
    {
      code: 4,
      meaning:
        "conflict: health.unhealthy (a component does not work; with --fail-on-degraded, or is degraded)",
    },
  ],
  seeAlso: ["agboss doctor", "agboss db status"],
};

export const DOCTOR_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  summary:
    "the preflight in one report: the variables the application reads, the CLI's state file, the database schema and the readiness",
  description:
    "Runs the checks a person or a coding agent would run by hand before starting the application: every env() and secret() it reads is set and valid ([environment.missing-variable], [environment.invalid-value]: named, never valued), .agboss/cli.sqlite is a private regular file, the database schema is this build's (agboss db status) and its stores and model providers answer (agboss health). A check that cannot run is a finding, never the end of the report. Exit 0 when nothing fails, 4 (doctor.unhealthy) when something does; a warning (a migration pending) does not fail.",
  usage: "agboss doctor [--profile <list>] [--application <path>] [--ephemeral]",
  options: [...OPERATOR_BASE],
  examples: [
    { command: "agboss doctor --json" },
    {
      command: "agboss doctor --profile prod --json",
      description: "the preflight of a production profile",
    },
  ],
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "read-only",
  interactive: "headless",
  exitCodes: [
    EXIT.ok,
    EXIT.usage,
    EXIT.language,
    { code: 4, meaning: "conflict: doctor.unhealthy (a check failed: see the findings)" },
  ],
  seeAlso: ["agboss health", "agboss db status", "agboss check"],
};
