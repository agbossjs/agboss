/**
 * #997, #1464 decision 26: the tests stage of `agboss gate run` — `tests.command` of the policy, run in
 * the project's root, fail-closed — and `tests.required` as the test-presence check of `gate check`.
 * What a component without a test is told is in tests/analysis/test-coverage.test.ts and the
 * end-to-end tests of tests/scaffold; here, the project is one `agboss create` writes.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { specFromFlags } from "../../src/scaffold/flags.js";
import type { WorkflowSpec } from "../../src/scaffold/plan.js";
import { planProject } from "../../src/scaffold/project.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { agboss, type AgbossCall } from "./agboss.js";

const tmp = new URL("../../.scaffold-tmp", import.meta.url).pathname;
const project = join(tmp, `gate-tests-${String(process.pid)}`);
const PASSES = 'tests: { command: "node -e \\"process.exit(0)\\"" }';
const FAILS = 'tests: { command: "node -e \\"process.exit(3)\\"" }';
const TRIGGER = "gates: { pull-request: {} }";

beforeAll(async () => {
  mkdirSync(tmp, { recursive: true });
  const spec = specFromFlags("desk", { yes: true }) as WorkflowSpec;
  await applyChanges(project, { create: planProject(spec), modify: [] });
});

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

interface RunResult {
  readonly stages: readonly { stage: string; status: string; exitCode: number }[];
  readonly pending: readonly string[];
  readonly failedStage?: string;
}
interface Envelope {
  readonly result: RunResult & {
    readonly checks?: readonly string[];
    readonly problems?: readonly { readonly code: string; readonly message: string }[];
  };
  readonly error?: { readonly code: string; readonly exitCode: number };
  readonly warnings?: readonly string[];
}

/**
 * `gate <verb> pull-request` on the project, with the policy given: in this process, so a mutant of the CLI's source
 * is seen (a child process runs the built `dist`, and the sandbox of the mutation run has none).
 */
async function gate(
  verb: "run" | "check",
  policy: string,
): Promise<{ call: AgbossCall & { ok: boolean; out: string }; json: Envelope }> {
  writeFileSync(join(project, "gates.yaml"), policy);
  const call = await agboss(["gate", verb, "pull-request", "--json"], project);
  return {
    call: { ...call, ok: call.code === 0, out: `${call.stdout}${call.stderr}` },
    json: JSON.parse(call.stdout) as Envelope,
  };
}

describe("#997: agboss gate run — the tests stage", () => {
  it("runs tests.command in the project's root after the gate passed; it is no longer pending", async () => {
    const { call, json } = await gate("run", `${PASSES}\n${TRIGGER}`);

    expect(call.ok, call.out).toBe(true);
    expect(json.result.stages).toEqual([
      { stage: "language", status: "passed", exitCode: 0 },
      { stage: "gate", status: "passed", exitCode: 0 },
      { stage: "tests", status: "passed", exitCode: 0 },
    ]);
    expect(json.result.pending).toEqual([]);
    expect((json.warnings ?? []).join("\n")).not.toContain("gate.stage-pending");
  });

  it("a command that fails is exit 7, tests.command-failed, at the tests stage", async () => {
    const { call, json } = await gate("run", `${FAILS}\n${TRIGGER}`);

    expect(call.code).toBe(7);
    expect(json.error).toMatchObject({ code: "tests.command-failed", exitCode: 7 });
    expect(json.result).toMatchObject({
      stages: [
        { stage: "language", status: "passed" },
        { stage: "gate", status: "passed" },
        { stage: "tests", status: "failed", exitCode: 7 },
      ],
      failedStage: "tests",
    });
  });

  it("tests required and no command to run them is exit 7: nothing passes by not being run", async () => {
    const { call, json } = await gate("run", `tests: { required: true }\n${TRIGGER}`);

    expect(call.code).toBe(7);
    expect(json.error).toMatchObject({ code: "gate.tests-command-missing" });
  });

  it("a trigger that asks tests: required takes the project's command", async () => {
    const { call, json } = await gate(
      "run",
      `${PASSES}\ngates: { pull-request: { tests: required } }`,
    );

    expect(call.ok, call.out).toBe(true);
    expect(json.result.stages.at(-1)).toEqual({ stage: "tests", status: "passed", exitCode: 0 });
  });

  it("a project without a tests line has no tests stage", async () => {
    const { call, json } = await gate("run", TRIGGER);

    expect(call.ok, call.out).toBe(true);
    expect(json.result.stages.map((stage) => stage.stage)).toEqual(["language", "gate"]);
  });
});

describe("#997: agboss gate check — the test contract", () => {
  it("is a check of the gate where the policy requires tests, and a project that declared none is told nothing", async () => {
    const required = await gate("check", `tests: { required: true }\n${TRIGGER}`);
    const undeclared = await gate("check", TRIGGER);

    expect(required.json.result.checks).toContain("tests");
    expect(undeclared.json.result.checks).not.toContain("tests");
  });

  it("names a component with no test, with the way to get a draft", async () => {
    rmSync(join(project, "tests/budgets/execution.budget.test.ts"));
    const { call, json } = await gate("check", `tests: { required: true }\n${TRIGGER}`);
    const problems = json.result.problems ?? [];

    expect(call.code).toBe(7);
    expect(problems.map((problem) => problem.code)).toContain("test.missing");
    expect(problems.map((problem) => problem.message).join("\n")).toContain(
      "agboss generate test --missing",
    );
  });
});
