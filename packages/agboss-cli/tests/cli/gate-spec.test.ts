import { describe, expect, it } from "vitest";
import { GATE_COMMAND } from "../../src/cli/gate-command.js";

/** The help text of `agboss gate` is what a person and an agent read before they run it: every word of it is pinned. */
describe("the command spec of agboss gate (#1464)", () => {
  it("is the spec the help shows", () => {
    expect(GATE_COMMAND).toMatchInlineSnapshot(`
      {
        "category": "Trust & Governance",
        "description": "What the project must hold for a pull request, a protected ref, a release or a schedule, by the policy in gates.yaml. A project with no gates.yaml is ungated: gate check looks at the environment only, gate run is a usage error (exit 2, gate.no-policy).",
        "options": [],
        "positionals": "check | run",
        "subcommands": {
          "check": {
            "category": "Trust & Governance",
            "cost": "free",
            "description": "Creates every component the start creates on the process's variables, fails (exit 7) on a required variable nothing sets, and, where gates.yaml declares cassettes, compares every VCR cassette with the components. Where the project signs (signers.jsonl, AGBOSS_SIGNERS_ROOT) or has a baseline, it also holds the registry against its pin, the ledger against the registry and every protected surface against its approval (--base <ref>: the ledger against the base branch's). --models also asks the providers what they serve (over the network: the secrets must be set); --cassettes checks the cassettes once without the policy declaring them.",
            "environmentVariables": [
              {
                "description": "a secret the application's defineEnv may require",
                "name": "PII_PSEUDONYM_KEY",
              },
            ],
            "examples": [
              {
                "command": "agboss gate check pull-request --json",
              },
              {
                "command": "agboss gate check pull-request --pr ./pr --base origin/main --json",
                "description": "from the trusted checkout, the pull request's tree read as data",
              },
              {
                "command": "agboss gate check release --models --json",
                "description": "also the models, over the network",
              },
            ],
            "exitCodes": [
              {
                "code": 0,
                "meaning": "ok",
              },
              {
                "code": 2,
                "meaning": "a usage error: an unknown or missing option or argument",
              },
              {
                "code": 3,
                "meaning": "language: the source breaks a rule (agboss check)",
              },
              {
                "code": 7,
                "meaning": "project gate: gates.yaml or the repository says no (gate check, gate run)",
              },
            ],
            "interactive": "headless",
            "layer": "project-gate",
            "mutates": "read-only",
            "network": "optional",
            "options": [
              {
                "help": "the module exporting the @Application (default: "agboss": { "application" } in package.json)",
                "name": "application",
                "type": "string",
                "value": "<path>",
              },
              {
                "help": "also check models against their providers (lists them over the network; secrets must be set)",
                "name": "models",
                "type": "boolean",
              },
              {
                "help": "also check the VCR cassettes now, once (gates.yaml's cassettes: {} makes every run check them)",
                "name": "cassettes",
                "type": "boolean",
              },
              {
                "help": "the pull request's checkout, read as data (#1467): the CLI and its node_modules are the trusted checkout's, nothing of this tree is imported, required or run — the stages that load the application are deferred to its own checkout",
                "name": "pr",
                "type": "string",
                "value": "<dir>",
              },
              {
                "help": "the base branch's git ref: a baseline there holds the approvals of this branch to the ledger, which a branch may only append to",
                "name": "base",
                "type": "string",
                "value": "<ref>",
              },
              {
                "help": "the project's root: where gates.yaml, signers.jsonl and eval/ are (default: the folder with the package.json above the application)",
                "name": "project",
                "type": "string",
                "value": "<dir>",
              },
              {
                "help": "the profiles of src/config/<name>.config.ts|yaml, layered over base: one name, or a,b / a+b (left to right; default dev)",
                "name": "profile",
                "type": "string",
                "value": "<list>",
              },
            ],
            "positionals": "<trigger> (pull-request | protected | release | schedule | model-switch — declared in gates.yaml)",
            "seeAlso": [
              "agboss gate run <trigger>",
              "agboss check",
              "agboss explain <code>",
            ],
            "summary": "the gate's static checks, $0 and offline: the process's variables, the signers' registry and the approvals, the cassettes (+ models, over the network) — reads the repository, git and process.env, runs no test and no eval",
            "usage": "agboss gate check <trigger> [--models] [--cassettes] [--pr <dir>] [--base <ref>] [--project <dir>] [--profile <list>] [--application <path>] [--json]",
          },
          "run": {
            "category": "Trust & Governance",
            "cost": "llm",
            "description": "Runs the stages the trigger declares in gates.yaml in one process, in a fixed order: the language (agboss check), the compatibility stage (compatibility.against), then gate check, then — on a protected ref or a release — supply-chain (every @agboss/* package of the lockfile verified against npm's Sigstore provenance, before any test or eval runs; the one stage that asks the network), then the tests, then build and attest (the manifest of the profiles the trigger attests, signed with the attester's key). A stage this version does not run yet is named in result.pending, never silently passed. Accepts no report committed to the repository as evidence. With --pr the gate runs from a trusted checkout of the base branch and reads the pull request's tree as data: only the trust checks run, and the stages that load its code (language, compatibility, tests, build) are named in result.deferred, to run in its own checkout afterwards (ADR-0038). The model-switch gate (#726) compares --base-profile with --candidate-profile: the candidate's shadow replay of production first (shadow:, $0), then the suites under both profiles on one meter (eval matrix's machinery, no replay cache); a regression is exit 5. Where gates.yaml limits the evals per period (maxSpendPerPeriod, with a spendStore) the stage's limits are clamped to what the window has left, and nothing left is exit 8 at $0. A gate with notify: tells its channel of a failure (exit 8 never: an inconclusive run is no regression).",
            "environmentVariables": [
              {
                "description": "the webhook of a gate's slack channel (notify: in gates.yaml)",
                "name": "AGBOSS_NOTIFY_SLACK_WEBHOOK",
              },
              {
                "description": "the bot token of a gate's telegram channel",
                "name": "AGBOSS_NOTIFY_TELEGRAM_TOKEN",
              },
              {
                "description": "the chat that channel writes to",
                "name": "AGBOSS_NOTIFY_TELEGRAM_CHAT",
              },
              {
                "description": "the GitHub Actions job summary file: the gate appends its Markdown verdict to it unless --no-summary or --summary <file> (read from the process's own environment, never the project's .env)",
                "name": "GITHUB_STEP_SUMMARY",
              },
            ],
            "examples": [
              {
                "command": "agboss gate run pull-request --json",
              },
              {
                "command": "agboss gate run pull-request --pr ./pr --base origin/main --json",
                "description": "CI's first step: the trust checks from the trusted checkout; the pull request's own run follows in ./pr",
              },
              {
                "command": "agboss gate run protected --json",
              },
              {
                "command": "agboss gate run model-switch --base-profile prod --candidate-profile candidate --shadow-report shadow.json --json",
                "description": "a model or provider change: the suites under both profiles and the candidate's shadow replay of production, exit 5 when it regressed",
              },
            ],
            "exitCodes": [
              {
                "code": 0,
                "meaning": "ok",
              },
              {
                "code": 2,
                "meaning": "a usage error: an unknown or missing option or argument",
              },
              {
                "code": 3,
                "meaning": "language: the source breaks a rule (agboss check)",
              },
              {
                "code": 5,
                "meaning": "quality: an eval case regressed against its baseline",
              },
              {
                "code": 6,
                "meaning": "compatibility: a contract no longer fits another build (check --against)",
              },
              {
                "code": 7,
                "meaning": "project gate: gates.yaml or the repository says no (gate check, gate run)",
              },
              {
                "code": 8,
                "meaning": "eval blocked: a judge, a budget, a holdout or a simulator stopped it",
              },
            ],
            "interactive": "headless",
            "layer": "project-gate",
            "mutates": "writes-external",
            "network": "optional",
            "options": [
              {
                "help": "the module exporting the @Application (default: "agboss": { "application" } in package.json)",
                "name": "application",
                "type": "string",
                "value": "<path>",
              },
              {
                "help": "CI's own attester key (default: AGBOSS_ATTESTER_KEY_PATH): signs the build manifest in the build-attestation namespace, no hardware key",
                "name": "attest-key",
                "type": "string",
                "value": "<file>",
              },
              {
                "help": "the pull request's checkout, read as data (#1467): the CLI and its node_modules are the trusted checkout's, nothing of this tree is imported, required or run — the stages that load the application are deferred to its own checkout",
                "name": "pr",
                "type": "string",
                "value": "<dir>",
              },
              {
                "help": "the base branch's git ref: a baseline there holds the approvals of this branch to the ledger, which a branch may only append to",
                "name": "base",
                "type": "string",
                "value": "<ref>",
              },
              {
                "help": "the project's root: where gates.yaml, signers.jsonl and eval/ are (default: the folder with the package.json above the application)",
                "name": "project",
                "type": "string",
                "value": "<dir>",
              },
              {
                "help": "the profiles of src/config/<name>.config.ts|yaml, layered over base: one name, or a,b / a+b (left to right; default dev)",
                "name": "profile",
                "type": "string",
                "value": "<list>",
              },
              {
                "help": "write the gate's Markdown verdict summary (stages, attribution counts, failing cases and next commands; no case or model text) to <file> (relative to where agboss was run, appended); when omitted and GITHUB_STEP_SUMMARY is set in the process's environment, appends to it automatically",
                "name": "summary",
                "type": "string",
                "value": "<file>",
              },
              {
                "help": "do not append the verdict summary to GITHUB_STEP_SUMMARY automatically",
                "name": "no-summary",
                "type": "boolean",
              },
              {
                "help": "model-switch only: the profile in production today (src/config/<name>.config.ts|yaml, a,b layered): the base the candidate is compared with",
                "name": "base-profile",
                "type": "string",
                "value": "<A>",
              },
              {
                "help": "model-switch only: the profile the switch moves to; a regression against the base is exit 5",
                "name": "candidate-profile",
                "type": "string",
                "value": "<B>",
              },
              {
                "help": "model-switch only: the candidate's agboss.shadow-replay report (agboss eval shadow-replay --profile <B> --report, --judges for maxJudgePassRateDrop), required where gates.model-switch.shadow is declared; a committed, incomplete or other profile's report is exit 7",
                "name": "shadow-report",
                "type": "string",
                "value": "<file.json>",
              },
            ],
            "positionals": "<trigger> (pull-request | protected | release | schedule | model-switch — declared in gates.yaml)",
            "seeAlso": [
              "agboss gate check <trigger>",
              "agboss check",
              "agboss eval plan",
              "agboss eval matrix",
              "agboss eval shadow-replay",
            ],
            "summary": "the single CI entry point: every stage the trigger declares in gates.yaml, fail-fast, each stage keeping its layer's exit code (3 language · 6 compatibility · 7 gate) — build and attest included: the manifest of the attested profiles, signed with CI's own key",
            "usage": "agboss gate run <trigger> [--base-profile <A> --candidate-profile <B> [--shadow-report <file.json>]] [--pr <dir>] [--base <ref>] [--project <dir>] [--attest-key <file>] [--summary <file> | --no-summary] [--profile <list>] [--application <path>] [--json]",
          },
        },
        "summary": "the project gate by trigger: static checks of the repository and the process (check), or every stage in CI (run)",
        "usage": "agboss gate <check|run> <trigger> [options]",
      }
    `);
  });
});
