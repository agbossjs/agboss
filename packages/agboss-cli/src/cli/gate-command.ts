import { APPLICATION, flag, PROFILE, type CommandSpec } from "./options.js";

const TRIGGER =
  "<trigger> (pull-request | protected | release | schedule — declared in gates.yaml)";

/**
 * `agboss gate <check|run> <trigger>` (#1464, #726): the project gate, layer 3 — what the project
 * must hold for a pull request, a protected ref, a release or a schedule, by the policy in the
 * protected `gates.yaml`. Failure is exit 7.
 */
export const GATE_COMMAND: CommandSpec = {
  summary:
    "the project gate by trigger: static checks of the repository and the process (check), or every stage in CI (run)",
  usage: "agboss gate <check|run> <trigger> [options]",
  positionals: "check | run",
  options: [],
  subcommands: {
    check: {
      summary:
        "the gate's static checks, $0 and offline: the process's variables, the cassettes (+ models, over the network) — reads the repository, git and process.env, runs no test and no eval",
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
    },
    run: {
      summary:
        "the single CI entry point: every stage the trigger declares in gates.yaml, fail-fast, each stage keeping its layer's exit code (3 language · 7 gate)",
      usage: "agboss gate run <trigger> [--profile <list>] [--application <path>] [--json]",
      positionals: TRIGGER,
      options: [APPLICATION, PROFILE],
    },
  },
};
