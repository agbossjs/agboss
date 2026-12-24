import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  installRecorded,
  recordedRegistry,
  writeRecordedLockfile,
} from "../supply-chain/recorded.js";
import { agboss, DESK_ALIASES_ALLOWED, envelope, fixture, type AgbossCall } from "./agboss.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

const WORKFLOW = fixture("test-workflow/test.workflow.ts");
const BROKEN = fixture("cli/broken.workflow.ts");
const DEEP = fixture("cli/deep.workflow.ts");
const NEEDS = fixture("cli/env-needs.application.ts");
const COMPACTION_GRACE = fixture("cli/compaction-grace.application.ts");

/** The four gates a lean Day-0 policy declares (#998, decision 49; the tests lines are in gate-tests.test.ts). */
const GATES = `
${DESK_ALIASES_ALLOWED}gates:
  pull-request: {}
  protected: { attest: [dev] }
  release: { attest: [dev] }
  schedule: {}
`;

/** A project root with a package.json and, when given, a gates.yaml. */
function project(policy?: string): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-gate-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "desk", agboss: {} }));
  writeProjectTsconfig(root);
  if (policy !== undefined) writeFileSync(join(root, "gates.yaml"), policy);
  writeRecordedLockfile(root);
  installRecorded(root, "@agboss/core");
  return root;
}

const gate = (
  argv: readonly string[],
  application: string,
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): Promise<AgbossCall> =>
  agboss(["gate", ...argv, "--application", application, "--json"], cwd, env, false, {
    supplyChain: recordedRegistry(),
  });

interface RunResult {
  readonly trigger: string;
  readonly stages: readonly { stage: string; status: string; exitCode: number }[];
  readonly pending: readonly string[];
  readonly failedStage?: string;
  readonly promoted?: boolean;
}

const runResult = (call: AgbossCall): RunResult => envelope(call).result as RunResult;

describe("#1464: agboss gate check <trigger>", () => {
  it("a project with no gates.yaml is ungated: only the checks that need no policy run, exit 0", async () => {
    const call = await gate(["check", "pull-request"], WORKFLOW, project());

    expect(call.code, call.stderr).toBe(0);
    expect(envelope(call).result).toMatchObject({
      trigger: "pull-request",
      policy: null,
      checks: ["environment"],
      problems: [],
    });
  });

  it("reads the policy the project declared, and runs the checks it declares", async () => {
    const call = await gate(["check", "release"], WORKFLOW, project(`cassettes: {}${GATES}`));

    expect(call.code, call.stderr).toBe(0);
    expect(envelope(call).result).toMatchObject({
      trigger: "release",
      policy: "gates.yaml",
      checks: ["environment", "cassettes", "model-pins"],
    });
  });

  it("--cassettes is a one-off opt-in: an ungated project checks its cassettes once, and without the flag none", async () => {
    const asked = await gate(["check", "pull-request", "--cassettes"], WORKFLOW, project());
    const plain = await gate(["check", "pull-request"], WORKFLOW, project());

    expect(asked.code, asked.stderr).toBe(0);
    expect((envelope(asked).result as { checks: string[] }).checks).toEqual([
      "environment",
      "cassettes",
    ]);
    expect((envelope(plain).result as { checks: string[] }).checks).toEqual(["environment"]);
  });

  it("runs no model call and no test: the opt-in --models is the only check that asks the network", async () => {
    const plain = await gate(["check", "pull-request"], WORKFLOW, project());

    expect((envelope(plain).result as { checks: string[] }).checks).not.toContain("models");
  });

  it("an unset variable the application needs is the gate's problem, exit 7, never a value", async () => {
    const call = await gate(["check", "pull-request"], NEEDS, project(), {});

    expect(call.code).toBe(7);
    expect(envelope(call)).toMatchObject({
      ok: false,
      error: { code: "gate.failed" },
      result: { failedStage: "gate" },
    });
    expect(call.stdout).toContain("[environment.missing-variable] ENV_NEEDS_URL is not set");
  });

  it("a source the language rejects is exit 3: the gate cannot say more than the language", async () => {
    const call = await gate(["check", "pull-request"], BROKEN, project());

    expect(call.code).toBe(3);
    expect(envelope(call)).toMatchObject({ error: { code: "check.failed" } });
  });

  it("the trigger is one of the four, and one the project declared: exit 2 otherwise", async () => {
    const root = project(GATES);
    const typo = await gate(["check", "pull-reqest"], WORKFLOW, root);
    const unknown = await gate(["check", "nightly"], WORKFLOW, root);
    const none = await gate(["check"], WORKFLOW, root);
    const undeclared = await gate(
      ["check", "schedule"],
      WORKFLOW,
      project("gates:\n  release: {}\n"),
    );

    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain('unknown trigger "pull-reqest"');
    expect(typo.stderr).toContain("pull-request");
    expect(unknown.code).toBe(2);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("expected agboss gate check <trigger>");
    expect(undeclared.code).toBe(2);
    expect(envelope(undeclared)).toMatchObject({ error: { code: "gate.trigger-not-declared" } });
  });

  it("a policy the gate cannot hold is gates.invalid, exit 7 — a misspelt line never does nothing", async () => {
    const call = await gate(
      ["check", "pull-request"],
      WORKFLOW,
      project("langauge: { warnings: error }"),
    );

    expect(call.code).toBe(7);
    expect(envelope(call)).toMatchObject({ error: { code: "gates.invalid" } });
  });

  it("#865 AC1: emits [retention.compaction-shorter-than-schedule] when retention.fullPayloadGraceWindow is shorter than gates.schedule.eval.every", async () => {
    const tooShort = await gate(
      ["check", "schedule"],
      COMPACTION_GRACE,
      project("gates:\n  schedule:\n    eval:\n      every: 7d\n      maxTokens: 1000\n"),
    );
    const longEnough = await gate(
      ["check", "schedule"],
      COMPACTION_GRACE,
      project("gates:\n  schedule:\n    eval:\n      every: 24h\n      maxTokens: 1000\n"),
    );

    const compactionOf = (call: AgbossCall) =>
      (envelope(call).warnings as string[]).filter((one) => one.startsWith("[retention."));
    expect(tooShort.code, tooShort.stderr).toBe(0);
    expect(compactionOf(tooShort)).toEqual([
      "[retention.compaction-shorter-than-schedule] retention.fullPayloadGraceWindow (86400000 ms) is shorter than gates.schedule.eval.every (7d): unflagged execution payloads will be compacted before the scheduled eval can score or mine them",
    ]);
    expect(tooShort.stderr).toContain("warning: [retention.compaction-shorter-than-schedule]");
    expect(longEnough.code, longEnough.stderr).toBe(0);
    expect(compactionOf(longEnough)).toEqual([]);
  });

  it("#1461: a model named by an alias stops protected and release at the models stage, exit 7, and is a warning on a pull request", async () => {
    const gates = "gates:\n  pull-request: {}\n  protected: {}\n  release: {}\n";
    const refused = await gate(["check", "release"], WORKFLOW, project(gates));
    const allowed = await gate(
      ["check", "protected"],
      WORKFLOW,
      project(`${DESK_ALIASES_ALLOWED}${gates}`),
    );
    const warned = await gate(["check", "pull-request"], WORKFLOW, project(gates));

    expect(refused.code).toBe(7);
    expect(envelope(refused)).toMatchObject({
      error: { code: "gate.failed" },
      result: { failedStage: "models", checks: ["environment", "model-pins"] },
    });
    const { problems } = envelope(refused).result as {
      problems: { code: string; message: string }[];
    };
    expect(problems.map((one) => [one.code, one.message.split(" ")[0]]).sort()).toEqual([
      ["model.unpinned-alias", "test/coder"],
      ["model.unpinned-alias", "test/researcher"],
      ["model.unpinned-alias", "typesafe/jev-1.13"],
    ]);
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(envelope(allowed).warnings).toEqual([]);
    expect(warned.code, warned.stderr).toBe(0);
    expect(warned.stderr).toContain("warning: [model.unpinned-alias] test/researcher is an alias");
  });
});

describe("#1464: agboss gate run <trigger>", () => {
  it("runs the stages in order, supply-chain first, and names what this version does not run yet", async () => {
    const root = project(GATES);
    const call = await gate(["run", "protected", "--project", root], WORKFLOW, root);

    expect(call.code, call.stderr).toBe(0);
    expect(runResult(call)).toEqual({
      trigger: "protected",
      stages: [
        { stage: "supply-chain", status: "passed", exitCode: 0 },
        { stage: "language", status: "passed", exitCode: 0 },
        { stage: "gate", status: "passed", exitCode: 0 },
      ],
      pending: ["attest"],
    });
    expect((envelope(call).warnings as string[]).join("\n")).not.toContain(
      "[gate.stage-pending] supply-chain",
    );
  });

  it("a pull request declares no supply-chain or attestation stage", async () => {
    const call = await gate(["run", "pull-request"], WORKFLOW, project(GATES));

    expect(runResult(call).pending).toEqual([]);
  });

  it("without a gates.yaml there is nothing to run: a usage error, exit 2", async () => {
    const call = await gate(["run", "pull-request"], WORKFLOW, project());

    expect(call.code).toBe(2);
    expect(envelope(call)).toMatchObject({ error: { code: "gate.no-policy" } });
  });

  it("a language error stops the run at the first stage with the language's exit code, 3", async () => {
    const call = await gate(["run", "pull-request"], BROKEN, project(GATES));

    expect(call.code).toBe(3);
    expect(runResult(call)).toMatchObject({
      stages: [{ stage: "language", status: "failed", exitCode: 3 }],
      failedStage: "language",
    });
  });

  it("a gate problem is exit 7 with the failed stage, after the language passed", async () => {
    const call = await gate(["run", "pull-request"], NEEDS, project(GATES), {});

    expect(call.code).toBe(7);
    expect(runResult(call)).toMatchObject({
      stages: [
        { stage: "language", status: "passed", exitCode: 0 },
        { stage: "gate", status: "failed", exitCode: 7 },
      ],
      failedStage: "gate",
    });
  });

  it("AC6: a warning passes the language; the policy's line makes it fail the gate, exit 7", async () => {
    const lenient = await gate(["run", "pull-request"], DEEP, project(GATES));
    const strict = await gate(
      ["run", "pull-request"],
      DEEP,
      project(`language: { warnings: error }${GATES}`),
    );
    const language = await agboss(["check", "--application", DEEP], project());

    expect(language.code).toBe(0);
    expect(lenient.code, lenient.stderr).toBe(0);
    expect(strict.code).toBe(7);
    expect(runResult(strict)).toMatchObject({
      stages: [{ stage: "language", status: "failed", exitCode: 7 }],
      failedStage: "language",
      promoted: true,
    });
    expect(envelope(strict)).toMatchObject({ error: { code: "gate.warnings-promoted" } });
    expect(strict.stderr).toContain("error (warning promoted by gates.yaml)");
  });

  it("takes no --models: that check is gate check's", async () => {
    const call = await agboss(
      ["gate", "run", "pull-request", "--models", "--application", WORKFLOW],
      project(GATES),
    );

    expect(call.code).toBe(2);
    expect(call.stderr).toContain("unknown option --models");
  });
});
