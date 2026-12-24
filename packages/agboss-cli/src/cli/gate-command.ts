import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE, text } from "./options.js";

const PROJECT = text(
  "project",
  "<dir>",
  "the project's root: where gates.yaml, signers.jsonl and eval/ are (default: the folder with the package.json above the application)",
);

const ATTEST_KEY = text(
  "attest-key",
  "<file>",
  "CI's own attester key (default: AGBOSS_ATTESTER_KEY_PATH): signs the build manifest in the build-attestation namespace, no hardware key",
);

const SUMMARY_OPTIONS = [
  text(
    "summary",
    "<file>",
    "write the gate's Markdown verdict summary (stages, attribution counts, failing cases and next commands; no case or model text) to <file> (relative to where agboss was run, appended); when omitted and GITHUB_STEP_SUMMARY is set in the process's environment, appends to it automatically",
  ),
  flag("no-summary", "do not append the verdict summary to GITHUB_STEP_SUMMARY automatically"),
];

const BASE = text(
  "base",
  "<ref>",
  "the base branch's git ref: a baseline there holds the approvals of this branch to the ledger, which a branch may only append to",
);

const PR = text(
  "pr",
  "<dir>",
  "the pull request's checkout, read as data (#1467): the CLI and its node_modules are the trusted checkout's, nothing of this tree is imported, required or run — the stages that load the application are deferred to its own checkout",
);

const TRIGGER =
  "<trigger> (pull-request | protected | release | schedule | model-switch — declared in gates.yaml)";

/** The model-switch gate's options (#726). */
const SWITCH_OPTIONS = [
  text(
    "base-profile",
    "<A>",
    "model-switch only: the profile in production today (src/config/<name>.config.ts|yaml, a,b layered): the base the candidate is compared with",
  ),
  text(
    "candidate-profile",
    "<B>",
    "model-switch only: the profile the switch moves to; a regression against the base is exit 5",
  ),
  text(
    "shadow-report",
    "<file.json>",
    "model-switch only: the candidate's agboss.shadow-replay report (agboss eval shadow-replay --profile <B> --report, --judges for maxJudgePassRateDrop), required where gates.model-switch.shadow is declared; a committed, incomplete or other profile's report is exit 7",
  ),
];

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
        "the gate's static checks, $0 and offline: the process's variables, the signers' registry and the approvals, the cassettes (+ models, over the network) — reads the repository, git and process.env, runs no test and no eval",
      description:
        "Creates every component the start creates on the process's variables, fails (exit 7) on a required variable nothing sets, and, where gates.yaml declares cassettes, compares every VCR cassette with the components. Where the project signs (signers.jsonl, AGBOSS_SIGNERS_ROOT) or has a baseline, it also holds the registry against its pin, the ledger against the registry and every protected surface against its approval (--base <ref>: the ledger against the base branch's). --models also asks the providers what they serve (over the network: the secrets must be set); --cassettes checks the cassettes once without the policy declaring them.",
      usage:
        "agboss gate check <trigger> [--models] [--cassettes] [--pr <dir>] [--base <ref>] [--project <dir>] [--profile <list>] [--application <path>] [--json]",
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
        PR,
        BASE,
        PROJECT,
        PROFILE,
      ],
      examples: [
        { command: "agboss gate check pull-request --json" },
        {
          command: "agboss gate check pull-request --pr ./pr --base origin/main --json",
          description: "from the trusted checkout, the pull request's tree read as data",
        },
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
        "the single CI entry point: every stage the trigger declares in gates.yaml, fail-fast, each stage keeping its layer's exit code (3 language · 6 compatibility · 7 gate) — build and attest included: the manifest of the attested profiles, signed with CI's own key",
      description:
        "Runs the stages the trigger declares in gates.yaml in one process, in a fixed order: the language (agboss check), the compatibility stage (compatibility.against), then gate check, then — on a protected ref or a release — supply-chain (every @agboss/* package of the lockfile verified against npm's Sigstore provenance, before any test or eval runs; the one stage that asks the network), then the tests, then build and attest (the manifest of the profiles the trigger attests, signed with the attester's key). A stage this version does not run yet is named in result.pending, never silently passed. Accepts no report committed to the repository as evidence. With --pr the gate runs from a trusted checkout of the base branch and reads the pull request's tree as data: only the trust checks run, and the stages that load its code (language, compatibility, tests, build) are named in result.deferred, to run in its own checkout afterwards (ADR-0038). The model-switch gate (#726) compares --base-profile with --candidate-profile: the candidate's shadow replay of production first (shadow:, $0), then the suites under both profiles on one meter (eval matrix's machinery, no replay cache); a regression is exit 5. Where gates.yaml limits the evals per period (maxSpendPerPeriod, with a spendStore) the stage's limits are clamped to what the window has left, and nothing left is exit 8 at $0. A gate with notify: tells its channel of a failure (exit 8 never: an inconclusive run is no regression).",
      usage:
        "agboss gate run <trigger> [--base-profile <A> --candidate-profile <B> [--shadow-report <file.json>]] [--pr <dir>] [--base <ref>] [--project <dir>] [--attest-key <file>] [--summary <file> | --no-summary] [--profile <list>] [--application <path>] [--json]",
      positionals: TRIGGER,
      options: [
        APPLICATION,
        ATTEST_KEY,
        PR,
        BASE,
        PROJECT,
        PROFILE,
        ...SUMMARY_OPTIONS,
        ...SWITCH_OPTIONS,
      ],
      examples: [
        { command: "agboss gate run pull-request --json" },
        {
          command: "agboss gate run pull-request --pr ./pr --base origin/main --json",
          description:
            "CI's first step: the trust checks from the trusted checkout; the pull request's own run follows in ./pr",
        },
        { command: "agboss gate run protected --json" },
        {
          command:
            "agboss gate run model-switch --base-profile prod --candidate-profile candidate --shadow-report shadow.json --json",
          description:
            "a model or provider change: the suites under both profiles and the candidate's shadow replay of production, exit 5 when it regressed",
        },
      ],
      layer: "project-gate",
      cost: "llm",
      network: "optional",
      mutates: "writes-external",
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
      environmentVariables: [
        {
          name: "AGBOSS_NOTIFY_SLACK_WEBHOOK",
          description: "the webhook of a gate's slack channel (notify: in gates.yaml)",
        },
        {
          name: "AGBOSS_NOTIFY_TELEGRAM_TOKEN",
          description: "the bot token of a gate's telegram channel",
        },
        { name: "AGBOSS_NOTIFY_TELEGRAM_CHAT", description: "the chat that channel writes to" },
        {
          name: "GITHUB_STEP_SUMMARY",
          description:
            "the GitHub Actions job summary file: the gate appends its Markdown verdict to it unless --no-summary or --summary <file> (read from the process's own environment, never the project's .env)",
        },
      ],
      seeAlso: [
        "agboss gate check <trigger>",
        "agboss check",
        "agboss eval plan",
        "agboss eval matrix",
        "agboss eval shadow-replay",
      ],
    },
  },
};
