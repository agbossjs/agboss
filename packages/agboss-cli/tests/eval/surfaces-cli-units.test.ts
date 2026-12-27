/**
 * #1466, #1480: `agboss eval surfaces` and the collection of surfaces every approval command stands on — which project it reads,
 * which surfaces a selection names, what a surface that cannot be hashed is, and what is said of each. The project's policy, the
 * suites and the intent changes are given, so the selection is read on its own.
 */
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SurfaceError } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    loadCliApplication: vi.fn(),
    contextOf: vi.fn(),
    applicationIdentityOf: vi.fn(),
    suiteSurfaces: vi.fn(),
    gatesOf: vi.fn(),
    policySurfaceOf: vi.fn(),
    runnerBoundaryWarningOf: vi.fn(),
    readIntentFiles: vi.fn(),
    projectRootOf: vi.fn(),
    targetIdentityReaderOf: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: lazy("loadCliApplication"),
}));
vi.mock("../../src/eval/source-context.js", () => ({ contextOf: lazy("contextOf") }));
vi.mock("../../src/eval/application-identity.js", () => ({
  applicationIdentityOf: lazy("applicationIdentityOf"),
}));
vi.mock("../../src/eval/suite-surfaces-cli.js", () => ({ suiteSurfaces: lazy("suiteSurfaces") }));
vi.mock("../../src/eval/project-policy.js", () => ({
  gatesOf: lazy("gatesOf"),
  policySurfaceOf: lazy("policySurfaceOf"),
  runnerBoundaryWarningOf: lazy("runnerBoundaryWarningOf"),
}));
vi.mock("../../src/eval/intent-files.js", () => ({ readIntentFiles: lazy("readIntentFiles") }));
vi.mock("../../src/eval/target-identity.js", () => ({
  targetIdentityReaderOf: lazy("targetIdentityReaderOf"),
}));
vi.mock("../../src/eval/project-root.js", () => ({ projectRootOf: lazy("projectRootOf") }));

const { collectSurfaces, evalSurfacesCommand, rootOf } =
  await import("../../src/eval/surfaces-cli.js");

const said: string[] = [];
const contextWith = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval surfaces",
    values,
    positionals: [],
    io: { cwd: "/work", env: {} },
    say: (line: string) => said.push(line),
  });
const surface = (
  itemId: string,
  parts: Record<string, string> = { prompt: "p" },
  hash = `${itemId}-hash-0123456789`,
) => ({
  itemId,
  hash,
  parts,
  kind: "case",
});
const refusal = async (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );

const POLICY = surface("project-policy", { "file:a": "1" }, "policyhash0123456789");
const INTENTS = { surfaces: [surface("intent-change:w/i")], intents: new Map(), problems: [] };
const SUITES = {
  surfaces: [surface("case:s/a"), surface("suite-policy:s"), surface("judge:j")],
  files: new Map([["s", "/p/s.ts"]]),
  cohorts: new Map([["case:s/a", ["region:eu"]]]),
  sourceProblems: [{ file: "a.ts", message: "m" }],
};

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.loadCliApplication.mockResolvedValue({
    path: { file: "/p/src/app.ts" },
    application: { name: "App" },
  });
  mocks.projectRootOf.mockReturnValue("/p");
  mocks.contextOf.mockReturnValue({ source: true });
  mocks.policySurfaceOf.mockReturnValue(POLICY);
  mocks.suiteSurfaces.mockResolvedValue(SUITES);
  mocks.readIntentFiles.mockReturnValue(INTENTS);
  mocks.applicationIdentityOf.mockReturnValue({ digest: "app-digest" });
  mocks.gatesOf.mockReturnValue({ gates: true });
});

describe("the project's root", () => {
  it("is --project from the working directory, else the folder of the nearest package.json above the application", () => {
    expect(rootOf(contextWith({ project: "sub/p" }), "/p/src/app.ts")).toBe(
      resolve("/work", "sub/p"),
    );
    expect(rootOf(contextWith({ project: "/abs/p" }), "/p/src/app.ts")).toBe("/abs/p");
    expect(rootOf(contextWith(), "/p/src/app.ts")).toBe("/p");
    expect(mocks.projectRootOf).toHaveBeenCalledWith("/p/src/app.ts", "/work");
    expect(rootOf(contextWith({ project: true }), "/p/src/app.ts")).toBe("/p");
  });
});

describe("the surfaces of the project", () => {
  it("are collected from the application, at the root, with the source context of the application", async () => {
    const context = contextWith();

    await collectSurfaces(context);

    expect(mocks.loadCliApplication).toHaveBeenCalledWith(context);
    expect(mocks.contextOf).toHaveBeenCalledWith("/p", "/p/src/app.ts");
    expect(mocks.policySurfaceOf).toHaveBeenCalledWith("/p", { source: true });
    expect(mocks.readIntentFiles).toHaveBeenCalledWith("/p");
  });

  it("are, by default, the project's policy and the surfaces of every suite, the intent changes left to those that ask", async () => {
    const found = await collectSurfaces(contextWith());

    expect([...found.surfaces.keys()]).toEqual([
      "project-policy",
      "case:s/a",
      "suite-policy:s",
      "judge:j",
    ]);
    expect(found).toMatchObject({
      root: "/p",
      suiteFiles: SUITES.files,
      cohorts: SUITES.cohorts,
      projectPolicy: "policyhash0123456789",
      intentFiles: INTENTS,
      sourceProblems: SUITES.sourceProblems,
    });
    expect(found.applicationDigestOf()).toBe("app-digest");
    expect(mocks.applicationIdentityOf).toHaveBeenCalledWith(
      "/p",
      "/p/src/app.ts",
      { name: "App" },
      { source: true },
    );
  });

  it("read the identity of a suite's target on demand (decision 145): the reader is made for the application, with its source context, and reads nothing until asked", async () => {
    const reader = vi.fn();
    mocks.targetIdentityReaderOf.mockReturnValue(reader);
    const context = contextWith();

    const found = await collectSurfaces(context);

    expect(found.targetIdentityOf).toBe(reader);
    expect(mocks.targetIdentityReaderOf).toHaveBeenCalledWith(
      context,
      { application: { name: "App" }, path: { file: "/p/src/app.ts" } },
      { source: true },
    );
    expect(reader).not.toHaveBeenCalled();
  });

  it("add the intent changes where the selection asks for them: those of review, approve and the gate", async () => {
    const found = await collectSurfaces(contextWith(), { withIntents: true });

    expect([...found.surfaces.keys()]).toEqual([
      "project-policy",
      "case:s/a",
      "suite-policy:s",
      "judge:j",
      "intent-change:w/i",
    ]);
  });

  it("are the policy's alone with --policy: no suite is loaded, the intent changes are not listed", async () => {
    const found = await collectSurfaces(contextWith(), { policyOnly: true, withIntents: true });

    expect([...found.surfaces.keys()]).toEqual(["project-policy"]);
    expect(mocks.suiteSurfaces).not.toHaveBeenCalled();
    expect(found.suiteFiles).toEqual(new Map());
    expect(found.cohorts).toEqual(new Map());
    expect(found.sourceProblems).toEqual([]);
    expect(found.projectPolicy).toBe("policyhash0123456789");
  });

  it("have the policy with a suite only where it is asked for, and always with a judge's selection left out", async () => {
    const suiteOnly = await collectSurfaces(contextWith(), { suite: "s" });
    const suiteWithPolicy = await collectSurfaces(contextWith(), { suite: "s", withPolicy: true });
    const judgeOnly = await collectSurfaces(contextWith(), { judge: "j" });
    const judgeWithPolicy = await collectSurfaces(contextWith(), { judge: "j", withPolicy: true });

    expect(suiteOnly.surfaces.has("project-policy")).toBe(false);
    expect(suiteWithPolicy.surfaces.has("project-policy")).toBe(true);
    expect(judgeOnly.surfaces.has("project-policy")).toBe(false);
    expect(judgeWithPolicy.surfaces.has("project-policy")).toBe(true);
    expect(mocks.suiteSurfaces.mock.calls.map((call) => call[3] as unknown)).toEqual([
      "s",
      "s",
      undefined,
      undefined,
    ]);
  });

  it("are the policy's alone where the selection says so, whatever else it names", async () => {
    const found = await collectSurfaces(contextWith(), { policyOnly: true, suite: "s" });

    expect([...found.surfaces.keys()]).toEqual(["project-policy"]);
    expect(mocks.suiteSurfaces).not.toHaveBeenCalled();
  });

  it("are none where a suite has none and the policy is not asked for: nothing is listed, and no judge is missed", async () => {
    mocks.suiteSurfaces.mockResolvedValue({ ...SUITES, surfaces: [] });

    const outcome = await evalSurfacesCommand(contextWith({ suite: "s" }));

    expect((outcome.result as { surfaces: unknown[] }).surfaces).toEqual([]);
    expect(said).toEqual([]);
    expect(mocks.suiteSurfaces).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      "s",
      expect.objectContaining({ withSourceProblems: false }),
    );
  });

  it("still tell the project's policy hash, though the selection does not list it", async () => {
    const found = await collectSurfaces(contextWith(), { suite: "s" });

    expect(found.projectPolicy).toBe("policyhash0123456789");
  });

  it("are refused where one cannot be hashed: it is a project error, with what the hashing said", async () => {
    mocks.suiteSurfaces.mockRejectedValue(
      new SurfaceError({ path: "judge:j", reason: "a judge with code needs its source digest" }),
    );

    const error = await refusal(collectSurfaces(contextWith()));

    expect([error?.kind, error?.code]).toEqual(["language", "eval.surface-uncanonical"]);
    expect(error?.message).toBe(
      new SurfaceError({ path: "judge:j", reason: "a judge with code needs its source digest" })
        .message,
    );
  });

  it("are refused as they were where a failure is none of the hashing's: it is not a surface error", async () => {
    mocks.suiteSurfaces.mockRejectedValue(new Error("disk on fire"));
    const plain = await refusal(collectSurfaces(contextWith()));
    mocks.suiteSurfaces.mockResolvedValue(SUITES);
    mocks.policySurfaceOf.mockImplementation(() => {
      throw new SurfaceError({ path: "project-policy", reason: "unreadable" });
    });
    const viaPolicy = await refusal(collectSurfaces(contextWith()));

    expect(plain?.message).toBe("disk on fire");
    expect(plain).not.toBeInstanceOf(CliError);
    expect([viaPolicy?.code, viaPolicy?.message]).toEqual([
      "eval.surface-uncanonical",
      new SurfaceError({ path: "project-policy", reason: "unreadable" }).message,
    ]);
  });
});

describe("agboss eval surfaces", () => {
  it("lists each surface as the start of its hash, its item and its parts, in the order of the items, and returns them", async () => {
    mocks.suiteSurfaces.mockResolvedValue({
      ...SUITES,
      surfaces: [
        surface("judge:j", { prompt: "p", model: "m" }),
        surface("case:s/a", { task: "t" }),
      ],
    });

    const outcome = await evalSurfacesCommand(contextWith());

    expect(said).toEqual([
      "case:s/a-has  case:s/a  [task]",
      "judge:j-hash  judge:j  [prompt, model]",
      "policyhash01  project-policy  [1 files]",
    ]);
    expect(
      (outcome.result as { surfaces: { itemId: string }[] }).surfaces.map((one) => one.itemId),
    ).toEqual(["case:s/a", "judge:j", "project-policy"]);
  });

  it("counts the files of a policy and names the other parts, files last", async () => {
    mocks.policySurfaceOf.mockReturnValue(
      surface(
        "project-policy",
        { "file:a": "1", tsconfig: "t", "file:b": "2", gates: "g" },
        "policyhash0123456789",
      ),
    );

    await evalSurfacesCommand(contextWith({ policy: true }));

    expect(said).toEqual(["policyhash01  project-policy  [tsconfig, gates, 2 files]"]);
    mocks.policySurfaceOf.mockReturnValue(
      surface("project-policy", { "file:a": "1" }, "policyhash0123456789"),
    );
    said.length = 0;
    await evalSurfacesCommand(contextWith({ policy: true }));
    expect(said).toEqual(["policyhash01  project-policy  [1 files]"]);
    mocks.policySurfaceOf.mockReturnValue(
      surface("project-policy", { gates: "g" }, "policyhash0123456789"),
    );
    said.length = 0;
    await evalSurfacesCommand(contextWith({ policy: true }));
    expect(said).toEqual(["policyhash01  project-policy  [gates]"]);
  });

  it("lists a suite's surfaces without the policy, and a judge's alone", async () => {
    await evalSurfacesCommand(contextWith({ suite: "s" }));
    const suiteLines = [...said];
    said.length = 0;
    const outcome = await evalSurfacesCommand(contextWith({ judge: "j" }));

    expect(suiteLines.map((one) => one.split("  ")[1])).toEqual([
      "case:s/a",
      "judge:j",
      "suite-policy:s",
    ]);
    expect(said.map((one) => one.split("  ")[1])).toEqual(["judge:j"]);
    expect((outcome.result as { surfaces: unknown[] }).surfaces).toHaveLength(1);
    expect(mocks.suiteSurfaces.mock.calls.at(-1)?.[3]).toBeUndefined();
  });

  it("is refused for a judge no suite has, naming it", async () => {
    const error = await refusal(evalSurfacesCommand(contextWith({ judge: "nobody" })));

    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe(
      'no judge named "nobody" in the project\'s suites — see agboss help eval surfaces',
    );
    expect(said).toEqual([]);
  });

  it("is refused for a selection that names more than one: suite, judge, policy and all are exclusive", async () => {
    for (const values of [
      { suite: "s", judge: "j" },
      { suite: "s", policy: true },
      { judge: "j", all: true },
      { policy: true, all: true },
      { suite: "s", judge: "j", policy: true, all: true },
    ]) {
      const error = await refusal(evalSurfacesCommand(contextWith(values)));

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
      expect(error?.message).toBe(
        "--suite, --judge, --policy and --all are exclusive — see agboss help eval surfaces",
      );
    }
    for (const values of [{ suite: "s" }, { judge: "j" }, { policy: true }, { all: true }, {}])
      await expect(evalSurfacesCommand(contextWith(values))).resolves.toBeDefined();
  });

  it("warns first of a runner that crosses the gate's boundary, where the policy is among what is listed", async () => {
    mocks.runnerBoundaryWarningOf.mockReturnValue("the runner may reach out");

    await evalSurfacesCommand(contextWith());
    const withPolicy = [...said];
    said.length = 0;
    await evalSurfacesCommand(contextWith({ suite: "s" }));
    const withoutPolicy = [...said];
    said.length = 0;
    await evalSurfacesCommand(contextWith({ judge: "j" }));

    expect(withPolicy[0]).toBe("warning: the runner may reach out");
    expect(withoutPolicy.some((one) => one.startsWith("warning:"))).toBe(false);
    expect(said.some((one) => one.startsWith("warning:"))).toBe(false);
    expect(mocks.gatesOf).toHaveBeenCalledWith("/p");
    expect(mocks.runnerBoundaryWarningOf).toHaveBeenCalledWith("/p", { gates: true });
  });

  it("says nothing of a boundary where there is none", async () => {
    mocks.runnerBoundaryWarningOf.mockReturnValue(undefined);

    await evalSurfacesCommand(contextWith());

    expect(said.some((one) => one.startsWith("warning:"))).toBe(false);
  });
});
