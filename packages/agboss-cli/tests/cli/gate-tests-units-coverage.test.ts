/**
 * #997: the test-presence check of the project gate — which components it names and how, and where the project is read from. The
 * analysis of the source is given, so each rule is read on its own.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import type { GateDataTarget } from "../../src/cli/gate-check.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = { openProjectSource: vi.fn(), coverageOf: vi.fn(), testFilesOf: vi.fn() };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/cli/project-source.js", () => ({
  openProjectSource: lazy("openProjectSource"),
}));
vi.mock("../../src/analysis/test-coverage.js", () => ({ coverageOf: lazy("coverageOf") }));
vi.mock("../../src/analysis/test-files.js", () => ({ testFilesOf: lazy("testFilesOf") }));

const { projectCoverage, testPresenceProblems } = await import("../../src/cli/gate-tests.js");

const projectWith = (files: string[]): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-coverage-")));
  for (const file of files) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "");
  }
  return root;
};
const targetOf = (cwd: string, applicationFile: string): GateDataTarget =>
  asFixture<GateDataTarget>({
    context: asFixture<CommandContext>({ io: { cwd, env: {} } }),
    applicationFile,
  });
const row = (parts: Record<string, unknown>) => ({
  file: "src/a.ts",
  line: 3,
  className: "Refunds",
  kind: "workflow",
  status: "missing",
  ...parts,
});
const HINT = "npx agboss generate test --missing writes drafts; fill their assertions";

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.testFilesOf.mockReturnValue(["tests/a.test.ts"]);
  mocks.openProjectSource.mockReturnValue({ project: true });
});

describe("the coverage of the project's components", () => {
  it("is read from the project the application is in, from its file, with the project's tests beside it", () => {
    const root = projectWith(["package.json", "src/app.ts"]);
    mocks.coverageOf.mockReturnValue([row({})]);

    const coverage = projectCoverage(join(root, "src/app.ts"));

    expect(coverage).toEqual([row({})]);
    expect(mocks.testFilesOf).toHaveBeenCalledWith(root);
    expect(mocks.openProjectSource).toHaveBeenCalledWith({
      root,
      files: ["src/app.ts", "tests/a.test.ts"],
    });
    expect(mocks.coverageOf).toHaveBeenCalledWith({ project: true }, "src/app.ts", [
      "tests/a.test.ts",
    ]);
  });

  it("is none for an application that is in no project: there is no package.json above it", () => {
    const lone = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-coverage-lone-")));

    expect(projectCoverage(join(lone, "app.ts"))).toEqual([]);
    expect(mocks.coverageOf).not.toHaveBeenCalled();
  });

  it("is told of an application with a backslash in the name of a folder as that folder is: the start file is its path, no more", () => {
    const root = projectWith(["package.json"]);
    mocks.coverageOf.mockReturnValue([]);

    projectCoverage(join(root, "we\\ird", "app.ts"));

    expect((mocks.coverageOf.mock.calls[0] as unknown[])[1]).toBe("we\\ird/app.ts");
  });
});

describe("the problems of the test contract", () => {
  it("are, for each component that is missing a test, has a test that says nothing or needs testAgent, its place, its class and its kind, with the way to a draft", async () => {
    const root = projectWith(["package.json", "src/app.ts"]);
    mocks.coverageOf.mockReturnValue([
      row({ status: "missing" }),
      row({ status: "incomplete", file: "src/b.ts", line: 9, className: "Desk", kind: "agent" }),
      row({
        status: "needs-test-agent",
        file: "src/c.ts",
        line: 1,
        className: "Router",
        kind: "agent",
      }),
      row({ status: "covered", file: "src/d.ts" }),
    ]);

    const problems = await testPresenceProblems(targetOf(root, join(root, "src/app.ts")));

    expect(problems).toEqual([
      {
        file: join("src", "a.ts"),
        line: 3,
        code: "test.missing",
        message: `Refunds (workflow): no test references it — ${HINT}`,
      },
      {
        file: join("src", "b.ts"),
        line: 9,
        code: "test.incomplete",
        message: `Desk (agent): its tests are todo, skipped, without an assertion or marked .only — ${HINT}`,
      },
      {
        file: join("src", "c.ts"),
        line: 1,
        code: "test.agent-needs-test-agent",
        message: `Router (agent): an agent with tools, knowledge, judges, guardrails, memory, files or a structured output is tested with testAgent — ${HINT}`,
      },
    ]);
  });

  it("name a component by its path from the working directory, not the project's root", async () => {
    const root = projectWith(["package.json", "sub/app.ts"]);
    mocks.coverageOf.mockReturnValue([row({ file: "sub/x.ts" })]);

    const problems = await testPresenceProblems(
      targetOf(join(root, "sub"), join(root, "sub/app.ts")),
    );

    expect(problems[0]?.file).toBe("x.ts");
  });

  it("are none, and nothing is read, for an application in no project", async () => {
    const lone = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-coverage-lone-")));

    expect(await testPresenceProblems(targetOf(lone, join(lone, "app.ts")))).toEqual([]);
    expect(mocks.coverageOf).not.toHaveBeenCalled();
  });
});
