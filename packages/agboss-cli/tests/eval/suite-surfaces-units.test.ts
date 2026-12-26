/**
 * #1466, #1467, decision 80: the surfaces of the eval suites of the application — what an inline function of a suite is digested
 * with, which suites a selection names, what a judge two suites give different fixtures is, and the cohorts, the files and the
 * source digests that go with them. The suites and their hashing are the core's, given here.
 */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SurfaceKind } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    checkEvalSuite: vi.fn(),
    cohortsOf: vi.fn(),
    functionSourceDigest: vi.fn(),
    judgeWorldsOf: vi.fn(),
    loadEvalSuites: vi.fn(),
    surfacesOfSuite: vi.fn(),
    assembleApplication: vi.fn(),
    judgesWithConflictingFixtures: vi.fn(),
    withSourceDigests: vi.fn(),
    staticDigestsOf: vi.fn(),
    projectRootOf: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  checkEvalSuite: lazy("checkEvalSuite"),
  cohortsOf: lazy("cohortsOf"),
  functionSourceDigest: lazy("functionSourceDigest"),
  judgeWorldsOf: lazy("judgeWorldsOf"),
  loadEvalSuites: lazy("loadEvalSuites"),
  surfacesOfSuite: lazy("surfacesOfSuite"),
}));
vi.mock("../../src/cli/cli-application.js", () => ({
  assembleApplication: lazy("assembleApplication"),
}));
vi.mock("../../src/eval/judge-gate-trust.js", () => ({
  judgesWithConflictingFixtures: lazy("judgesWithConflictingFixtures"),
}));
vi.mock("../../src/eval/source-digest/sourced.js", () => ({
  withSourceDigests: lazy("withSourceDigests"),
}));
vi.mock("../../src/eval/source-digest/static-digests.js", () => ({
  staticDigestsOf: lazy("staticDigestsOf"),
}));
vi.mock("../../src/eval/project-root.js", () => ({ projectRootOf: lazy("projectRootOf") }));

const { suiteSurfaces, surfacesOfFound, withSuiteClosure } =
  await import("../../src/eval/suite-surfaces-cli.js");

const contextOf = (values: OptionValues = {}, env: object = { K: "v" }): CommandContext =>
  asFixture<CommandContext>({
    command: "eval surfaces",
    values,
    positionals: [],
    io: { cwd: "/work", env, registerTypeScript: false },
  });
const refusal = async (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("an inline function of a suite", () => {
  const suite = asFixture<Parameters<typeof withSuiteClosure>[1]>(
    class Suite {
      readonly marker = true;
    },
  );
  const fn = (): number => 1;

  beforeEach(() => {
    mocks.functionSourceDigest.mockReturnValue("fn-digest");
  });

  it("is digested with the closure of its suite, as the context has it: the suite's own, none where it has none", () => {
    const known = {
      suiteClosureOf: vi.fn().mockReturnValue("closure"),
      sourceDigestOf: vi.fn().mockReturnValue("component-digest"),
    };

    const context = withSuiteClosure(asFixture(known), suite);

    expect(context.functionDigest?.(fn)).toBe(sha("fn-digest\nclosure"));
    expect(known.suiteClosureOf).toHaveBeenCalledWith(suite);
    expect(known.sourceDigestOf).not.toHaveBeenCalled();
    expect(mocks.functionSourceDigest).toHaveBeenCalledWith(fn);
    const none = { suiteClosureOf: () => undefined, sourceDigestOf: () => "component-digest" };
    expect(withSuiteClosure(asFixture(none), suite)).toBe(none);
  });

  it("is digested with the component digest of the suite where the context has no closure of suites at all", () => {
    const known = { sourceDigestOf: vi.fn().mockReturnValue("component-digest") };

    const context = withSuiteClosure(asFixture(known), suite);

    expect(context.functionDigest?.(fn)).toBe(sha("fn-digest\ncomponent-digest"));
    expect(known.sourceDigestOf).toHaveBeenCalledWith(suite);
    expect(withSuiteClosure(asFixture({}), suite)).toEqual({});
    expect(withSuiteClosure(asFixture({ sourceDigestOf: () => undefined }), suite)).toEqual({
      sourceDigestOf: expect.any(Function),
    });
  });

  it("keeps everything else the context says", () => {
    const known = { suiteClosureOf: () => "closure", other: "kept" };

    expect(withSuiteClosure(asFixture(known), suite)).toMatchObject({ other: "kept" });
  });
});

describe("the surfaces of one suite", () => {
  const found = asFixture<Parameters<typeof surfacesOfFound>[3]>({
    name: "desk",
    file: "/p/eval-suites/desk.eval-suite.ts",
    suite: class Desk {
      readonly marker = true;
    },
  });
  const loaded = asFixture<Parameters<typeof surfacesOfFound>[1]>({ application: { name: "App" } });
  const known = asFixture<Parameters<typeof surfacesOfFound>[2]>({
    suiteClosureOf: () => undefined,
  });
  const context = contextOf({ profile: "prod" });

  beforeEach(() => {
    mocks.checkEvalSuite.mockReturnValue({ judges: [], cases: [] });
    mocks.surfacesOfSuite.mockReturnValue(["surface-a"]);
  });

  it("are those of the suite's meta, in the context of the suite, with the folder of its file for the files beside it", async () => {
    const work: Parameters<typeof surfacesOfFound>[4] = {};

    const surfaces = await surfacesOfFound(context, loaded, known, found, work);

    expect(surfaces).toEqual(["surface-a"]);
    expect(mocks.checkEvalSuite).toHaveBeenCalledWith({ name: "App" }, found.suite);
    expect(mocks.surfacesOfSuite).toHaveBeenCalledWith(
      { judges: [], cases: [] },
      expect.anything(),
      { dir: dirname(found.file) },
    );
    expect(mocks.assembleApplication).not.toHaveBeenCalled();
  });

  it("give the suite no world of a judge where it names none: there is no judgeWorldOf in its context", async () => {
    await surfacesOfFound(context, loaded, known, found, {});

    expect("judgeWorldOf" in (mocks.surfacesOfSuite.mock.calls[0]?.[1] as object)).toBe(false);
  });

  it("need the application assembled, once and without secrets, only where the suite names a judge, by itself or in a case", async () => {
    const assembled = { assembled: true };
    mocks.assembleApplication.mockResolvedValue(assembled);
    mocks.judgeWorldsOf.mockResolvedValue(new Map([["J", "world"]]));
    const work: Parameters<typeof surfacesOfFound>[4] = {};

    for (const meta of [
      { judges: ["j"], cases: [] },
      { judges: [], cases: [{ judges: ["j"] }] },
    ]) {
      mocks.checkEvalSuite.mockReturnValue(meta);
      await surfacesOfFound(context, loaded, known, found, work);
    }

    expect(mocks.assembleApplication).toHaveBeenCalledTimes(1);
    expect(mocks.assembleApplication).toHaveBeenCalledWith(context, loaded, "prod", {
      withoutSecrets: true,
    });
    expect(work.assembled).toBe(assembled);
    expect(mocks.judgeWorldsOf).toHaveBeenCalledTimes(2);
    expect(mocks.judgeWorldsOf.mock.calls[0]).toEqual([
      assembled,
      { judges: ["j"], cases: [] },
      { K: "v" },
    ]);
  });

  it("need no application where the cases name no judge, whether they list none or an empty list", async () => {
    mocks.checkEvalSuite.mockReturnValue({ judges: [], cases: [{}, { judges: [] }] });

    await surfacesOfFound(context, loaded, known, found, {});

    expect(mocks.assembleApplication).not.toHaveBeenCalled();
    expect(mocks.judgeWorldsOf).not.toHaveBeenCalled();
  });

  it("give each judge the world it is judged in, besides the suite's own context", async () => {
    mocks.checkEvalSuite.mockReturnValue({ judges: ["j"], cases: [] });
    mocks.assembleApplication.mockResolvedValue({});
    const worlds = new Map([["J", "world-of-j"]]);
    mocks.judgeWorldsOf.mockResolvedValue(worlds);

    await surfacesOfFound(context, loaded, known, found, {});

    const given = mocks.surfacesOfSuite.mock.calls[0]?.[1] as {
      judgeWorldOf: (cls: unknown) => unknown;
    };
    expect(given.judgeWorldOf("J")).toBe("world-of-j");
    expect(given.judgeWorldOf("other")).toBeUndefined();
  });
});

describe("the surfaces of the suites a selection names", () => {
  const surfaceOf = (itemId: string, kind = SurfaceKind.Case) => ({
    itemId,
    kind,
    hash: "h",
    parts: {},
  });
  const suites = [
    {
      name: "a",
      file: "/p/eval-suites/a.eval-suite.ts",
      suite: class A {
        readonly marker = true;
      },
    },
    {
      name: "b",
      file: "/p/eval-suites/b.eval-suite.ts",
      suite: class B {
        readonly marker = true;
      },
    },
  ];
  const loaded = asFixture<Parameters<typeof suiteSurfaces>[1]>({
    application: { name: "App" },
    path: { file: "/p/src/app.ts" },
  });
  const known = asFixture<Parameters<typeof suiteSurfaces>[2]>({});

  beforeEach(() => {
    mocks.loadEvalSuites.mockResolvedValue(suites);
    mocks.checkEvalSuite.mockImplementation((_app: unknown, suite: { name: string }) => ({
      suite: suite.name,
      judges: [],
      cases: [{ name: `${suite.name.toLowerCase()}-1` }, { name: `${suite.name.toLowerCase()}-2` }],
    }));
    mocks.surfacesOfSuite.mockImplementation((meta: { suite: string }) => [
      surfaceOf(`suite-policy:${meta.suite}`),
    ]);
    mocks.judgesWithConflictingFixtures.mockReturnValue([]);
    mocks.cohortsOf.mockImplementation((_meta: unknown, one: { name: string }) => [
      `cohort-of-${one.name}`,
    ]);
    mocks.projectRootOf.mockReturnValue("/p");
    mocks.staticDigestsOf.mockReturnValue({ problems: [{ file: "a.ts", message: "m" }] });
    mocks.withSourceDigests.mockImplementation((surfaces: unknown[]) => surfaces);
  });

  it("are every suite's, when none is named, loaded from the application as the context loads", async () => {
    const out = await suiteSurfaces(contextOf(), loaded, known, undefined);

    expect(mocks.loadEvalSuites).toHaveBeenCalledWith({ name: "App" }, { typescript: false });
    expect(out.surfaces.map((one) => one.itemId)).toEqual(["suite-policy:A", "suite-policy:B"]);
    expect([...out.files]).toEqual([
      ["a", "/p/eval-suites/a.eval-suite.ts"],
      ["b", "/p/eval-suites/b.eval-suite.ts"],
    ]);
  });

  it("are the named suite's alone; a name no suite has is a usage error", async () => {
    const out = await suiteSurfaces(contextOf(), loaded, known, "b");
    const error = await refusal(suiteSurfaces(contextOf(), loaded, known, "nobody"));

    expect(out.surfaces).toHaveLength(1);
    expect([...out.files.keys()]).toEqual(["b"]);
    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe('no eval suite named "nobody" — see agboss help eval surfaces');
  });

  it("carry the cohorts of each case by its item id, and where each suite's file is", async () => {
    const out = await suiteSurfaces(contextOf(), loaded, known, undefined);

    expect([...out.cohorts]).toEqual([
      ["case:a/a-1", ["cohort-of-a-1"]],
      ["case:a/a-2", ["cohort-of-a-2"]],
      ["case:b/b-1", ["cohort-of-b-1"]],
      ["case:b/b-2", ["cohort-of-b-2"]],
    ]);
    expect(mocks.cohortsOf.mock.calls[0]?.[0]).toMatchObject({ suite: "A" });
  });

  it("carry the source digest of each, read from the application's own project, and what could not be vouched for", async () => {
    const digested = [surfaceOf("case:x/y")];
    mocks.withSourceDigests.mockReturnValue(digested);

    const out = await suiteSurfaces(contextOf(), loaded, known, undefined);

    expect(out.surfaces).toBe(digested);
    expect(out.sourceProblems).toEqual([{ file: "a.ts", message: "m" }]);
    expect(mocks.projectRootOf).toHaveBeenCalledWith("/p/src/app.ts", "/work");
    expect(mocks.staticDigestsOf).toHaveBeenCalledWith({
      root: "/p",
      applicationFile: "/p/src/app.ts",
    });
    expect(mocks.withSourceDigests.mock.calls[0]?.[0]).toHaveLength(2);
    expect(mocks.withSourceDigests.mock.calls[0]?.[1]).toEqual({
      problems: [{ file: "a.ts", message: "m" }],
    });
  });

  it("are refused where a judge has different fixtures files in different suites: it is one signed item with one set", async () => {
    mocks.judgesWithConflictingFixtures.mockReturnValue(["j1", "j2"]);

    const error = await refusal(suiteSurfaces(contextOf(), loaded, known, undefined));

    expect([error?.kind, error?.code]).toEqual(["language", "eval.judge-fixtures-conflict"]);
    expect(error?.message).toBe(
      "judge j1, j2 has different fixtures files in different suites — a judge is one signed item with one set of fixtures: keep one judges/<judge>.fixtures.jsonl for it",
    );
    expect(mocks.staticDigestsOf).not.toHaveBeenCalled();
  });

  it("skips static source digesting when no suite matches and the caller does not need sourceProblems", async () => {
    mocks.loadEvalSuites.mockResolvedValue([]);

    const skipped = await suiteSurfaces(contextOf(), loaded, known, undefined, {
      withSourceProblems: false,
    });
    expect(mocks.staticDigestsOf).not.toHaveBeenCalled();
    expect(skipped.surfaces).toEqual([]);
    expect(skipped.sourceProblems).toEqual([]);

    const kept = await suiteSurfaces(contextOf(), loaded, known, undefined);
    expect(mocks.staticDigestsOf).toHaveBeenCalledTimes(1);
    expect(kept.sourceProblems).toEqual([{ file: "a.ts", message: "m" }]);
  });
});
