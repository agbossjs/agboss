import { EVOLVE_CODES } from "./cli-codes-evolve.js";
import { HOLDOUT_CODES } from "./cli-codes-holdout.js";
import { RUN_CODES } from "./cli-codes-run.js";
import { OTHER_CODES } from "./cli-codes-other.js";
import { GATE_EVAL_CODES } from "./cli-codes-gate-eval.js";
import { TRIAGE_CODES } from "./cli-codes-triage.js";
import { SOURCE_CODES } from "./cli-codes-source.js";
import { SUPPLY_CHAIN_CODES } from "./cli-codes-supply-chain.js";
import type { CliErrorKind } from "./errors.js";

/**
 * The codes a command ends with when it fails (#1494): every `CliError` the CLI throws, by code, with the
 * kind that gives its exit code (#1464, #1480) and what it means. `agboss explain <code>` and
 * `agboss explain --list --json` read them beside the rules of the language and the runtime errors, and
 * `Envelope.error.explainCommand` names one only when it is here. A test holds this list against the
 * codes the source throws.
 */
export interface CliCode {
  readonly code: string;
  readonly kind: CliErrorKind;
  readonly means: string;
  readonly fix?: string;
}

const usage = (code: string, means: string, fix?: string): CliCode => ({
  code,
  kind: "usage",
  means,
  ...(fix === undefined ? {} : { fix }),
});

/** Usage errors (exit 2): the command line is wrong. */
export const USAGE_CODES: readonly CliCode[] = [
  usage("usage.unknown-command", "no such command or subcommand", "agboss help lists them"),
  usage(
    "usage.unknown-option",
    "an option the command does not take",
    "agboss help <command> lists its options; the error names the closest",
  ),
  usage(
    "usage.option-value",
    "an option's value is missing or not one it takes",
    "give a value from the list the error names (choices), or the form help shows",
  ),
  usage("usage.missing-option", "a required option is missing", "add the option the error names"),
  usage(
    "usage.option-missing",
    "agboss build has nowhere to write: no --out and no build.outputDirectory in gates.yaml",
    "pass --out <dir>, or set build.outputDirectory",
  ),
  usage(
    "usage.missing-argument",
    "a required argument is missing",
    "agboss help <command> shows the arguments",
  ),
  usage(
    "usage.unexpected-argument",
    "an argument the command does not take",
    "remove it; a snapshot path goes after --against",
  ),
  usage("usage.invalid", "the command line could not be read", "agboss help <command>"),
  usage(
    "usage.unknown-code",
    "agboss explain does not know the code",
    "agboss explain --list lists every code",
  ),
  usage(
    "usage.unknown-migration",
    "agboss migrate has no such step",
    "agboss migrate imports or agboss migrate db",
  ),
  usage(
    "usage.not-in-project",
    'the command works only in an AGBoss project: no package.json with an "agboss" field here or above',
    'run it in the project, or add "agboss": {} to its package.json',
  ),
  usage(
    "usage.tty-required",
    "the command needs an interactive terminal, and stdin is not one (or --json asked for machine output on an interactive command)",
    "use the non-interactive form: agboss run --json (instead of chat), --yes (on create), --list --json (on eval review), or --headless (on dev, studio, eval ui, hub ui)",
  ),
  usage(
    "usage.human-touch-required",
    "the project requires a hardware key (signing.mode: hardware) and nobody can touch one here",
    "hand the command in the error's nextCommand to a person at a terminal",
  ),
  usage(
    "usage.confirmation-required",
    "the command changes or removes data and nothing was confirmed where nobody can answer",
    "run it with --dry-run to see what would change, then with the confirmation the error names (--yes, or --confirm <selector>)",
  ),
  usage(
    "usage.signing-failed",
    "ssh-keygen could not sign the record",
    "check the key file and that the key is loaded",
  ),
  usage(
    "usage.signing-rejected",
    "the key is not an approver the registry holds, or the signature did not verify",
    "agboss signers list shows who may approve",
  ),
  usage(
    "eval.intent-required",
    "a change of what is right (an expectation, a tool assertion, a pause outcome, a retirement, a threshold) is signed under an approved intent change, and none was named — the kind of the change is read from the parts that moved, never from --kind",
    "write eval-suites/intent-changes/<workflow>/<id>.intent.yaml, have it signed (agboss eval approve --item intent-change:<workflow>/<id>), then pass --intent <workflow>/<id>",
  ),
  usage(
    "eval.intent-not-approved",
    "the intent change named is a draft nobody signed, was edited after it was signed, or its signer was revoked",
    "agboss eval review shows its state; an intent change is signed by a person and never edited afterwards (a later meaning is a new one that supersedes it)",
  ),
  usage(
    "eval.intent-scope",
    "the intent change's scope does not cover the cohorts or the nodes the case had when it was approved, does not name the case in scope.cases, names no cohort, has an empty or repeated scope.nodes or scope.cases, or names an invariant",
    "name the cohorts the change is for in scope.cohorts, the nodes in scope.nodes and the exact cases in scope.cases (<suite>/<case>; retiring a suite's policy needs every active case of the suite named); an invariant (Path Scope, compensation, budgets, tenancy, PII, a security case) is in no scope",
  ),
  usage(
    "eval.intent-after-record",
    "the intent change a record cites was signed after the record (or in the same batch, or at a later signed time): an intent change is signed before an expectation is rewritten or retired under it, and the order is read from the ledger's batches and their signed times, never from git. At signing time: this machine's clock is behind the time the intent change was signed",
    "sign the intent change first (agboss eval approve --item intent-change:<workflow>/<id>) and the change under it in a later batch; sync the system clock; a ledger whose batches were reordered is restored to the order they were signed in",
  ),
  usage(
    "eval.intent-covers-invariant",
    "an invariant case is never rewritten or retired under an intent change",
    "change the invariant with a person's review outside an intent change: a new case beside it, never a rewrite",
  ),
  usage(
    "usage.signing-unavailable",
    "ssh-keygen could not run on this machine",
    "install OpenSSH with FIDO2 support (brew install openssh)",
  ),
  usage(
    "application.not-found",
    "the module that exports the @Application was not found",
    'set "agboss": { "application" } in package.json, or pass --application <path>',
  ),
  usage(
    "compatibility.no-snapshots",
    "the compatibility layer was asked for with no snapshot to compare with",
    "agboss check --against <path>, or compatibility.against in gates.yaml",
  ),
  usage("eval.labels-invalid", "a labels file is not one JSON line per label"),
  usage("eval.labels-not-found", "the labels file was not found", "pass --labels <labels.jsonl>"),
  usage(
    "eval.no-runs",
    "the folder holds no eval run artifact",
    "pass --dir <folder of run artifacts>",
  ),
  usage(
    "eval.no-suites",
    "the application has no eval suite",
    "write an @EvalSuite under eval-suites/",
  ),
  usage(
    "eval.prune-cache-link",
    "agboss eval prune-cache found a symbolic link in a cache folder or above it, or a real path outside the project: nothing was removed",
    "replace the link with a real folder, or name another --replay-cache",
  ),
  usage(
    "eval.report-too-large",
    "the run is too large for one HTML page",
    "show it as a table, or run fewer cases",
  ),
  usage("eval.run-invalid", "the file is not an eval run artifact", "pass the file --report wrote"),
  usage("eval.run-not-found", "the eval run artifact was not found"),
  usage(
    "eval.run-ambiguous",
    "two run artifacts are runs of one suite, so coverage cannot tell which to read",
    "name one file",
  ),
  usage(
    "eval.taxonomy-invalid",
    "the failure taxonomy file is not valid",
    "fix the file named in the error",
  ),
  usage(
    "eval.unknown-suite",
    "the application has no suite of that name",
    "agboss describe lists the suites",
  ),
  usage(
    "gate.no-policy",
    "agboss gate run needs a gates.yaml and the project has none",
    "write gates.yaml (agboss create writes one)",
  ),
  usage(
    "gate.trigger-not-declared",
    "gates.yaml declares no gate for the trigger",
    "declare it under gates:",
  ),
  usage("gate.unknown-trigger", "the trigger is none of the five gates.yaml knows"),
  usage("hub.report-too-large", "the mesh is too large for one HTML page"),
  usage("rag.not-found", "the application has no knowledge base of that name"),
  usage("rag.scope-required", "an Owner or Custom knowledge base needs --scope"),
  usage("rag.tenant-required", "a knowledge base that is not Shared needs --tenant"),
  usage(
    "records.ambiguous-execution",
    "two tenants have an execution with that id",
    "add --tenant <id>",
  ),
  usage("records.tenant-required", "the command needs --tenant <id> (or --all-tenants)"),
  usage("scaffold.usage", "the scaffold was asked for something it cannot write"),
];

/** Every code a command can end with. */
export const CLI_CODES: readonly CliCode[] = [
  ...USAGE_CODES,
  ...EVOLVE_CODES,
  ...TRIAGE_CODES,
  ...HOLDOUT_CODES,
  ...OTHER_CODES,
  ...RUN_CODES,
  ...GATE_EVAL_CODES,
  ...SUPPLY_CHAIN_CODES,
  ...SOURCE_CODES,
];
