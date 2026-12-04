import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE } from "./options.js";

const TRIGGER =
  "<trigger> (pull-request | protected | release | schedule — declared in gates.yaml)";

/**
 * `agboss gate <check|run> <trigger>` (#1464, #726): the project gate, layer 3 — what the project
 * must hold for a pull request, a protected ref, a release or a schedule, by the policy in the
 * protected `gates.yaml`. Failure is exit 7.
 */
export const GATE_COMMAND: CommandSpec = {
  category: "Trust & Governance",
  summary:
    "the project gate by trigger: static checks of the repository and the process (check), or every stage in CI (run)",
  description:
    "What the project must hold for a pull request, a protected ref, a release or a schedule, by the policy in gates.yaml. A project with no gates.yaml is ungated: gate check looks at the environment only, gate run is a usage error (exit 2, gate.no-policy).",
  usage: "agboss gate <check|run> <trigger> [options]",
  positionals: "check | run",
  options: [],
  subcommands: {
    check: {
      category: "Trust & Governance",
      summary:
        "the gate's static checks, $0 and offline: the process's variables, the cassettes (+ models, over the network) — reads the repository, git and process.env, runs no test and no eval",
      description:
        "Creates every component the start creates on the process's variables, fails (exit 7) on a required variable nothing sets, and, where gates.yaml declares cassettes, compares every VCR cassette with the components. --models also asks the providers what they serve (over the network: the secrets must be set); --cassettes checks the cassettes once without the policy declaring them.",
      usage:
        "agboss gate check <trigger> [--models] [--cassettes] [--profile <list>] [--application <path>] [--json]",
      positionals: TRIGGER,
      options: [
        APPLICATION,
        flag(
          "models",
          "also check models against their providers (lists them over the network; secrets must be set)",
        ),
        flag(
          "cassettes",
          "also check the VCR cassettes now, once (gates.yaml's cassettes: {} makes every run check them)",
        ),
        PROFILE,
      ],
      examples: [
        { command: "agboss gate check pull-request --json" },
        {
          command: "agboss gate check release --models --json",
          description: "also the models, over the network",
        },
      ],
      layer: "project-gate",
      cost: "free",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.gate],
      environmentVariables: [
        {
          name: "PII_PSEUDONYM_KEY",
          description: "a secret the application's defineEnv may require",
        },
      ],
      seeAlso: ["agboss gate run <trigger>", "agboss check", "agboss explain <code>"],
    },
    run: {
      category: "Trust & Governance",
      summary:
        "the single CI entry point: every stage the trigger declares in gates.yaml, fail-fast, each stage keeping its layer's exit code (3 language · 6 compatibility · 7 gate)",
      description:
        "Runs the stages the trigger declares in gates.yaml in one process, in a fixed order: the language (agboss check), the compatibility stage (compatibility.against), then gate check. A stage this version does not run yet is named in result.pending, never silently passed. Accepts no report committed to the repository as evidence.",
      usage: "agboss gate run <trigger> [--profile <list>] [--application <path>] [--json]",
      positionals: TRIGGER,
      options: [APPLICATION, PROFILE],
      examples: [
        { command: "agboss gate run pull-request --json" },
        { command: "agboss gate run protected --json" },
      ],
      layer: "project-gate",
      cost: "llm",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        EXIT.language,
        EXIT.quality,
        EXIT.compatibility,
        EXIT.gate,
        EXIT.blocked,
      ],
      seeAlso: ["agboss gate check <trigger>", "agboss check", "agboss eval plan"],
    },
  },
};
