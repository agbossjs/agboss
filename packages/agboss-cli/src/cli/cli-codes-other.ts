import type { CliCode } from "./cli-codes.js";
import type { CliErrorKind } from "./errors.js";

const of = (
  kind: CliErrorKind,
  rows: readonly (readonly [string, string, string?])[],
): readonly CliCode[] =>
  rows.map(([code, means, fix]) => ({ code, kind, means, ...(fix === undefined ? {} : { fix }) }));

/** The failures that are not usage errors, by the exit code each gives (language 3 to internal 1). */
export const OTHER_CODES: readonly CliCode[] = [
  ...of("language", [
    [
      "eval.trace-payload-compacted",
      "the execution was kept with its payloads compacted: nothing is left to draft an eval case from",
      "promote an execution before its grace window ends, or mark it an anomaly so the compaction leaves it whole",
    ],
    ["eval.drafts-invalid", "an eval drafts file is not JSON or not an eval drafts file"],
    [
      "eval.judge-no-finish",
      "no workflow finish has the output the judge judges, so there is nothing to write fixtures of",
    ],
    ["application.load", "the application module could not be loaded"],
    ["application.package-json", "the project's package.json could not be read"],
    ["application.path-invalid", "the application path is not a file the CLI can load"],
    [
      "application.path-not-set",
      "no application is set",
      'set "agboss": { "application" } in package.json, or pass --application',
    ],
    ["build.command-failed", "build.command of gates.yaml failed"],
    ["build.no-core", "@agboss/core was not found, so no build manifest can be written"],
    ["build.no-output", "the build left nothing in its output directory"],
    [
      "check.failed",
      "agboss check found a problem in the source",
      "agboss explain <code> for each problem",
    ],
    ["eval.case-invalid", "an eval case does not fit its start's input"],
    ["eval.judge-fixtures-conflict", "two fixtures of a judge disagree"],
    ["eval.judge-fixtures-invalid", "a judge's fixtures file is not valid"],
    [
      "eval.registry-invalid",
      "the signers' registry does not verify",
      "agboss signers list says why",
    ],
    [
      "eval.signing-not-initialized",
      "signing was asked for and the registry was never started",
      "agboss signers init --key <path>",
    ],
    ["eval.surface-uncanonical", "a protected surface has no canonical form"],
    [
      "eval.source-digest-incomplete",
      "the analyzer cannot read the items of a suite as data (a name that is no literal, a syntax error, a suite file of the wrong shape, a tsconfig that remaps imports), so no approval of them can be checked without running code",
      "write the suite so its name, its cases and its prompt files are literals, and keep its data files inside the project",
    ],
    [
      "eval.item-deferred",
      "the code of a case, a suite's policy or a judge is outside the declarative subset, so --pr does not vouch for its source digest: the protected gate verifies it after human review",
    ],
    [
      "eval.approved-source-left-subset",
      "the approved source of an item changed and is now outside the declarative subset: --pr does not vouch for it; read it before the protected gate",
    ],
    ["graph.rules", "the workflow breaks graph rules"],
    ["hub.duplicate-application", "two snapshots describe one application"],
    ["hub.input-not-found", "a path given to agboss hub does not exist"],
    ["hub.input-schema", "a file given to agboss hub is not a snapshot, a run or an export"],
    ["model.configuration", "a model setting does not fit its model"],
    ["profile.invalid", "a profile of src/config/ is not valid"],
    ["records.not-found", "the execution record was not found"],
    ["erase.unknown-job", "no erasure request has this id"],
    [
      "snapshots.unknown-build",
      "the application never registered this build: agboss snapshots export lists its builds",
    ],
    [
      "erase.no-anonymisation-key",
      "an actor cannot be anonymised: the application names neither anonymisationSecret nor piiSecret",
      "name anonymisationSecret (or piiSecret) in the @DatabaseStorage, the same on every instance",
    ],
    ["erase.manifest-invalid", "a provenance manifest is not JSON Lines of { kind, tenantId, id }"],
    ["records.not-kept", "the execution's record was not kept (retention.executionRecords)"],
    ["records.unreadable", "an executions export is not readable"],
    ["scaffold.project", "the project the scaffold works on is not valid"],
    ["skills.setting-invalid", '"agboss": { "skills" } in package.json is not a boolean'],
    ["studio.application-export", "the application module does not export the application class"],
    ["workflow.assembly", "a workflow or its components could not be assembled"],
    ["workflow.load", "a workflow module could not be loaded"],
    ["workflow.no-text-start", "the start takes no text: pass --input <json>"],
  ]),
  ...of("conflict", [
    ["eval.fixtures-changed-after-review", "a judge's fixtures changed after they were reviewed"],
    ["eval.surface-changed", "a protected surface changed under a signature in progress"],
    ["holds.change-failed", "some held executions could not be changed: their holds stand"],
    ["steer.refused", "the thread takes no directive now (see details.cause): nothing written"],
    [
      "erase.cannot-cancel",
      "an erasure past phase 1 (erasing or completed) is not called off: erased_at is irreversible",
    ],
    [
      "erase.blocked-by-open-pauses",
      "an actor is the one assignee of open pauses: nothing was changed",
      "reassign those pauses, or pass --reassign-open-pauses-to <assignee>",
    ],
    [
      "erase.blocked-by-undo",
      "an erasure waits: an execution has not drained its undo, nothing was erased and the block stays",
    ],
    [
      "erase.trees-failed",
      "some executions of an erasure could not be cancelled, read or marked (details.jobId, details.executionIds): the request is not finished and its block stays",
      "cure what they fail on and run the same command again; --abandon-undo goes past a cancel or a read that fails, never past a mark",
    ],
    [
      "erase.running",
      "another instance runs this erasure request",
      "check it with agboss erase status <job-id>",
    ],
    [
      "erase.completed-with-residue",
      "an erasure completed, but the write-ahead log of a store file could not be truncated: another connection holds it",
      "close the other connections and run PRAGMA wal_checkpoint(TRUNCATE) on the file",
    ],
    [
      "scaffold.conflict",
      "a file the command would write already exists",
      "--force keeps its wiring, --reset drops it",
    ],
    ["signers.already-initialized", "the registry was already started"],
    ["signers.pin-conflict", "the local pin and the registry's first record differ"],
    ["run.pause-closed", "the pause was already answered, cancelled or expired"],
  ]),
  ...of("quality", [
    ["eval.baseline-broken", "a run with a case that did not pass every run is no baseline"],
    ["eval.pareto-regressed", "a cost, token, latency or retry budget moved past its pareto limit"],
    ["eval.regressed", "a case regressed against its baseline"],
    ["eval.slice-regressed", "a cohort's pass rate dropped past sliceTolerance"],
  ]),
  ...of("compatibility", [
    [
      "check.incompatible",
      "a declared contract no longer fits a snapshot of another build",
      "agboss explain <federation code>",
    ],
  ]),
  ...of("gate", [
    [
      "judge.unapproved-fixtures",
      "a judge's fixtures are drafts nobody approved: the approvals' state is the project gate's layer",
      "approve the fixtures; agboss help eval lists the verbs",
    ],
    [
      "eval.baseline-loosened",
      "a saved baseline loosens a metric past the ratchet and no signed waiver allows it",
    ],
    ["eval.baseline-unsigned", "the baseline was measured over cases nobody approved"],
    [
      "eval.blind-nodes",
      "a node of the selection has no approved case that ran it live with a check on it (--no-blind-nodes)",
      "agboss eval coverage --json lists each node's state; approve a case that runs it, or save the suites' baselines again",
    ],
    ["eval.waiver-expired", "a waiver expired while its loosening is still in the baseline"],
    ["tests.command-failed", "tests.command of gates.yaml exited non-zero in gate run"],
    ["gate.failed", "the project gate found a problem", "agboss explain <code> for each"],
    [
      "gate.warnings-promoted",
      "gates.yaml makes a warning an error (language or compatibility: { warnings: error })",
    ],
    [
      "gate.attest-registry",
      "the build cannot be attested: no signers registry, or one that does not verify",
    ],
    ["gate.attest-signer", "the attester's key is not an active attester of the registry"],
    ["gate.attest-invalid", "the attestation the gate made does not verify against the registry"],
    [
      "gate.tests-command-missing",
      "gates.yaml requires tests and names no tests.command to run them",
    ],
    [
      "gate.pr-code-refused",
      "--pr was asked to load code from the pull request's tree (the CLI runs from inside it, --application names a module of it, NODE_OPTIONS or NODE_PATH reach it) or does not name a folder",
      "run the gate from a trusted checkout of the base branch with its own npm ci, and pass the pull request's checkout as --pr",
    ],
    ["gates.invalid", "gates.yaml is not a gate policy: an unknown line, or a wrong value"],
  ]),
  ...of("eval-blocked", [
    ["eval.budget-exceeded", "--max-spend or --max-tokens stopped the run; nothing was saved"],
    ["eval.judge-fixtures-unsigned", "a judge's fixtures are not signed"],
    [
      "eval.judge-inconclusive",
      "the Judge Gate could not tell whether a judge is reliable (too few fixtures, a spend limit)",
    ],
    [
      "eval.judge-unreliable",
      "the Judge Gate found a judge unreliable: what it scores is not trusted",
    ],
  ]),
  ...of("internal", [
    ["create.npm-install", "npm install failed after the project was written"],
    ["internal", "an unexpected error: a bug in agboss", "--debug prints the stack"],
    ["rag.interrupted", "the knowledge base build was interrupted"],
    ["studio.server", "the Studio server stopped"],
  ]),
];
