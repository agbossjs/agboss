/**
 * #863, #1467: what `--affected` reads of a project — the standing of each suite (its surfaces of the tier, the classes the analyzer
 * was asked for and how far it vouches for them, the policy and the runtime) and what is decided of each from it. The project is the
 * test's own: its surfaces, its source context and its baselines are made here, so that each rule is seen alone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { JudgeGateTrigger, SurfaceError } from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CliApplication } from "../../src/cli/cli-application.js";
import type { CommandContext } from "../../src/cli/context.js";

const mocks = vi.hoisted(() => ({
  surfacesOfFound: vi.fn(),
  contextOf: vi.fn(),
  policySurfaceOf: vi.fn(),
  runtimeIdentityOf: vi.fn(),
  applicationIdentityOf: vi.fn(),
  baselineSourceOf: vi.fn(),
  checkEvalSuite: vi.fn(),
  targetIdentityOfFound: vi.fn(),
}));
vi.mock("../../src/eval/suite-surfaces-cli.js", () => ({ surfacesOfFound: mocks.surfacesOfFound }));
vi.mock("../../src/eval/source-context.js", () => ({ contextOf: mocks.contextOf }));
vi.mock("../../src/eval/project-policy.js", () => ({ policySurfaceOf: mocks.policySurfaceOf }));
vi.mock("../../src/eval/runtime-identity.js", () => ({
  runtimeIdentityOf: mocks.runtimeIdentityOf,
}));
vi.mock("../../src/eval/application-identity.js", () => ({
  applicationIdentityOf: mocks.applicationIdentityOf,
}));
vi.mock("../../src/eval/affected-baseline.js", () => ({
  baselineSourceOf: mocks.baselineSourceOf,
}));
vi.mock("../../src/eval/target-identity.js", () => ({
  targetIdentityOfFound: mocks.targetIdentityOfFound,
}));
vi.mock("../../src/eval/surfaces-cli.js", () => ({ rootOf: () => "/root" }));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  checkEvalSuite: mocks.checkEvalSuite,
}));

const { selectionOf, standingsOf } = await import("../../src/eval/affected-cli.js");

class App {
  readonly kind = "app";
}
class ClassA {
  readonly kind = "a";
}
class ClassB {
  readonly kind = "b";
}
class SuiteClass {
  readonly kind = "suite";
}

const found = (name: string, suite: object = SuiteClass) =>
  asFixture<Parameters<typeof standingsOf>[2][number]>({ name, suite });
const loaded = asFixture<CliApplication>({ application: App, path: { file: "/root/app.ts" } });
const contextWith = (env: NodeJS.ProcessEnv = {}) =>
  asFixture<CommandContext>({ values: {}, io: { env, cwd: "/root" } });

const surface = (itemId: string, hash = `h-${itemId}`) => ({ itemId, hash });
let closure: Record<string, "complete" | "incomplete" | "unknown"> = {};
const known = {
  closureOf: (cls: { name: string }) => closure[cls.name] ?? "complete",
  sourceDigestOf: (cls: { name: string }) => `digest-of-${cls.name}`,
};

/** A node suite (it has a target) with a core case and a full case. */
const nodeMeta = {
  target: ClassA,
  cases: [{ name: "c1" }, { name: "c2", tier: EvalTier.Full }, { name: "c3", tier: EvalTier.Core }],
};

beforeEach(() => {
  closure = {};
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.contextOf.mockReturnValue(known);
  mocks.runtimeIdentityOf.mockReturnValue({ coreVersion: "1.2.3", lockfileDigest: "lock" });
  mocks.policySurfaceOf.mockReturnValue({ hash: "policy-hash" });
  mocks.checkEvalSuite.mockReturnValue(nodeMeta);
  mocks.surfacesOfFound.mockResolvedValue([]);
  mocks.applicationIdentityOf.mockReturnValue({ digest: "app-digest", isComplete: true });
  mocks.targetIdentityOfFound.mockResolvedValue({ digest: "target-digest", unpinned: {} });
});

describe("the standing of a suite", () => {
  it("is its surfaces of the tier: the suite's own items, the cases of the tier by their id, and no other suite's", async () => {
    mocks.surfacesOfFound.mockResolvedValue([
      surface("suite-policy:s"),
      surface("judge:j"),
      surface("case:s/c1"),
      surface("case:s/c2"),
      surface("case:s/c3"),
      surface("case:s/c4"),
      surface("case:other/c1"),
    ]);

    const core = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Core)).get("s");
    const full = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get("s");

    expect(Object.keys(core?.surfaces ?? {})).toEqual([
      "suite-policy:s",
      "judge:j",
      "case:s/c1",
      "case:s/c3",
    ]);
    expect(Object.keys(full?.surfaces ?? {})).toEqual([
      "suite-policy:s",
      "judge:j",
      "case:s/c1",
      "case:s/c2",
      "case:s/c3",
    ]);
    expect(core?.surfaces["judge:j"]).toBe("h-judge:j");
  });

  it("is, for a suite of one node, the runtime of the project, its policy and the digest of its target, with no application", async () => {
    const standing = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get(
      "s",
    );

    expect(standing?.runtime).toStrictEqual({
      coreVersion: "1.2.3",
      lockfileDigest: "lock",
      projectPolicy: "policy-hash",
      targetDigest: "target-digest",
    });
    expect(mocks.applicationIdentityOf).not.toHaveBeenCalled();
    expect(standing).not.toHaveProperty("targetUnpinned");
    expect(standing?.incomplete).toEqual([]);
    expect(standing?.missing).toEqual([]);
    expect(standing).not.toHaveProperty("unhashable");
  });

  it("does not hold a suite of one node to the application's closure: it runs the node alone", async () => {
    closure = { App: "incomplete" };

    const standing = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get(
      "s",
    );

    expect(standing?.incomplete).toEqual([]);
    expect(standing?.missing).toEqual([]);
  });

  it("asks for no digest where the context has none to give: a class is then neither digested nor held to anything", async () => {
    mocks.contextOf.mockReturnValue({ closureOf: known.closureOf });
    let asked: unknown = "not asked";
    mocks.surfacesOfFound.mockImplementation(
      (_c: unknown, _l: unknown, tracked: { sourceDigestOf: (cls: unknown) => unknown }) => {
        asked = tracked.sourceDigestOf(ClassA);
        return Promise.resolve([]);
      },
    );

    await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full);

    expect(asked).toBeUndefined();
  });

  it("holds a suite of one node to the closure of what its target's digest asked for, and names the parts a target cannot be pinned by (decision 145)", async () => {
    closure = { ClassB: "incomplete" };
    mocks.targetIdentityOfFound.mockImplementation(
      (_context: unknown, _loaded: unknown, how: { sourceDigestOf: (cls: unknown) => unknown }) => {
        how.sourceDigestOf(ClassB);
        return Promise.resolve({ unpinned: { "rag:Kb": "no version", "code:ClassB": "dynamic" } });
      },
    );

    const standing = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get(
      "s",
    );

    expect(standing?.incomplete).toEqual(["ClassB"]);
    expect(standing?.targetUnpinned).toEqual(["rag:Kb", "code:ClassB"]);
    expect(standing?.runtime).not.toHaveProperty("targetDigest");
  });

  it("reads the identity of the target for a node suite only, and a suite with no identity has none to be pinned by", async () => {
    mocks.checkEvalSuite.mockReturnValue({ target: undefined, cases: [] });
    await standingsOf(contextWith(), loaded, [found("w")], EvalTier.Core);
    expect(mocks.targetIdentityOfFound).not.toHaveBeenCalled();

    mocks.checkEvalSuite.mockReturnValue(nodeMeta);
    mocks.targetIdentityOfFound.mockResolvedValue(undefined);
    const standing = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Core)).get(
      "s",
    );

    expect(standing?.runtime).not.toHaveProperty("targetDigest");
    expect(standing).not.toHaveProperty("targetUnpinned");
  });

  it("is, for a suite of a workflow, the identity of the application it runs on, and the application's own closure", async () => {
    mocks.checkEvalSuite.mockReturnValue({ target: undefined, cases: [] });
    closure = { App: "incomplete" };

    const standing = (await standingsOf(contextWith(), loaded, [found("w")], EvalTier.Core)).get(
      "w",
    );

    expect(mocks.applicationIdentityOf).toHaveBeenCalledWith("/root", "/root/app.ts", App, known);
    expect(standing?.runtime).toStrictEqual({
      coreVersion: "1.2.3",
      lockfileDigest: "lock",
      projectPolicy: "policy-hash",
      applicationDigest: "app-digest",
    });
    expect(standing?.incomplete).toEqual(["App"]);
    expect(standing?.missing).toEqual([]);
  });

  it("has no application digest where the analyzer holds none, and no policy hash where the policy cannot be hashed", async () => {
    mocks.checkEvalSuite.mockReturnValue({ target: undefined, cases: [] });
    mocks.applicationIdentityOf.mockReturnValue({ digest: undefined, isComplete: false });
    mocks.policySurfaceOf.mockImplementation(() => {
      throw new SurfaceError({ path: "gates.yaml", reason: "not YAML" });
    });

    const standing = (await standingsOf(contextWith(), loaded, [found("w")], EvalTier.Core)).get(
      "w",
    );

    expect(standing?.runtime).toStrictEqual({ coreVersion: "1.2.3", lockfileDigest: "lock" });
    expect(standing?.unhashable).toMatch(/gates\.yaml/u);
  });

  it("names the classes the surfaces asked a digest for by how far the analyzer vouches for them, once each, in the order asked", async () => {
    mocks.surfacesOfFound.mockImplementation(
      (
        _context: unknown,
        _loaded: unknown,
        tracked: { sourceDigestOf: (cls: unknown) => unknown },
      ) => {
        expect(tracked.sourceDigestOf(ClassB)).toBe("digest-of-ClassB");
        expect(tracked.sourceDigestOf(ClassA)).toBe("digest-of-ClassA");
        tracked.sourceDigestOf(ClassB);
        return Promise.resolve([]);
      },
    );
    closure = { ClassA: "incomplete", ClassB: "unknown" };

    const standing = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get(
      "s",
    );

    expect(standing?.incomplete).toEqual(["ClassA"]);
    expect(standing?.missing).toEqual(["ClassB"]);
  });

  it("hands the rest of the source context on to the surfaces as it is", async () => {
    let seen: Record<string, unknown> = {};
    mocks.surfacesOfFound.mockImplementation(
      (_c: unknown, _l: unknown, tracked: Record<string, unknown>) => {
        seen = tracked;
        return Promise.resolve([]);
      },
    );

    await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full);

    expect(seen.closureOf).toBe(known.closureOf);
  });

  it("leaves a suite's own class out of the classes it is held to when the project's files do not reach it, and keeps it when they do and it is incomplete", async () => {
    mocks.surfacesOfFound.mockImplementation(
      (_c: unknown, _l: unknown, tracked: { sourceDigestOf: (cls: unknown) => unknown }) => {
        tracked.sourceDigestOf(SuiteClass);
        tracked.sourceDigestOf(ClassA);
        return Promise.resolve([]);
      },
    );
    closure = { SuiteClass: "unknown", ClassA: "unknown" };
    const unreached = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get(
      "s",
    );
    closure = { SuiteClass: "incomplete", ClassA: "incomplete" };
    const incomplete = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get(
      "s",
    );
    closure = { SuiteClass: "complete", ClassA: "complete" };
    const complete = (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get(
      "s",
    );

    expect(unreached?.missing).toEqual(["ClassA"]);
    expect(incomplete?.incomplete).toEqual(["SuiteClass", "ClassA"]);
    expect(complete?.incomplete).toEqual([]);
    expect(complete?.missing).toEqual([]);
  });

  it("is unhashable with the first refusal: the policy's before a surface's, or the surface's alone, and none when all is well", async () => {
    const refuse = (why: string) => new SurfaceError({ path: "somewhere", reason: why });
    const standing = async () =>
      (await standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).get("s");

    mocks.surfacesOfFound.mockRejectedValue(refuse("a hook reads outside"));
    const surfaceOnly = await standing();
    mocks.policySurfaceOf.mockImplementation(() => {
      throw refuse("a policy that is not YAML");
    });
    const both = await standing();
    mocks.surfacesOfFound.mockResolvedValue([surface("suite-policy:s")]);
    const policyOnly = await standing();
    mocks.policySurfaceOf.mockReturnValue({ hash: "policy-hash" });
    const none = await standing();

    expect(surfaceOnly?.unhashable).toContain("a hook reads outside");
    expect(surfaceOnly?.surfaces).toStrictEqual({});
    expect(both?.unhashable).toContain("a policy that is not YAML");
    expect(policyOnly?.unhashable).toContain("a policy that is not YAML");
    expect(none).not.toHaveProperty("unhashable");
  });

  it("lets through what is not a refusal of a surface: a bug is not an unhashable suite", async () => {
    mocks.surfacesOfFound.mockRejectedValue(new TypeError("a bug"));
    await expect(standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).rejects.toThrow(
      "a bug",
    );

    mocks.surfacesOfFound.mockResolvedValue([]);
    mocks.policySurfaceOf.mockImplementation(() => {
      throw new TypeError("another bug");
    });
    await expect(standingsOf(contextWith(), loaded, [found("s")], EvalTier.Full)).rejects.toThrow(
      "another bug",
    );
  });

  it("asks the context for the project once, whatever the number of suites, and holds each by its name", async () => {
    mocks.surfacesOfFound.mockResolvedValue([surface("suite-policy:one")]);

    const standings = await standingsOf(
      contextWith(),
      loaded,
      [found("one"), found("two")],
      EvalTier.Full,
    );

    expect([...standings.keys()]).toEqual(["one", "two"]);
    expect(mocks.contextOf).toHaveBeenCalledTimes(1);
    expect(mocks.contextOf).toHaveBeenCalledWith("/root", "/root/app.ts");
    expect(mocks.runtimeIdentityOf).toHaveBeenCalledTimes(1);
    expect(mocks.policySurfaceOf).toHaveBeenCalledTimes(1);
  });
});

describe("what is decided of each suite", () => {
  const section = (surfaces: Record<string, string>, runtime = {}) => ({
    kind: "found",
    section: { surfaces, runtime },
  });
  const baselineOf = (standing: unknown, over: object = {}) => ({
    file: "eval-suites/baselines/s.baseline.json",
    standing,
    ...over,
  });
  const decide = (trigger: JudgeGateTrigger | undefined, env: NodeJS.ProcessEnv, ref = "") =>
    selectionOf(contextWith(env), loaded, [found("s")], {
      tier: EvalTier.Full,
      ref,
      ...(trigger === undefined ? {} : { trigger }),
    });

  it("is unaffected where the baseline is what the suite is now, and affected for each reason it is not", async () => {
    mocks.surfacesOfFound.mockResolvedValue([surface("suite-policy:s", "p")]);
    const runtime = {
      coreVersion: "1.2.3",
      lockfileDigest: "lock",
      projectPolicy: "policy-hash",
      targetDigest: "target-digest",
    };

    mocks.baselineSourceOf.mockReturnValue(baselineOf(section({ "suite-policy:s": "p" }, runtime)));
    const same = await decide(undefined, {});
    mocks.baselineSourceOf.mockReturnValue(
      baselineOf(section({ "suite-policy:s": "old" }, runtime)),
    );
    const changed = await decide(undefined, {});
    mocks.baselineSourceOf.mockReturnValue(baselineOf({ kind: "none", tier: "full" }));
    const none = await decide(undefined, {});

    expect(same).toEqual([
      {
        suite: "s",
        isAffected: false,
        reasons: [],
        baseline: baselineOf(section({ "suite-policy:s": "p" }, runtime)),
      },
    ]);
    expect(changed[0]).toMatchObject({ suite: "s", isAffected: true });
    expect(changed[0]?.reasons.map((reason) => reason.code)).toEqual(["surface-changed"]);
    expect(none[0]?.reasons).toEqual([{ code: "no-baseline", tier: "full" }]);
    expect(mocks.baselineSourceOf).toHaveBeenCalledWith(expect.anything(), "s", EvalTier.Full, "");
  });

  it("is a whole run where the trigger asks for one: every suite is affected, with no reason, and nothing is read", async () => {
    for (const [trigger, env] of [
      [JudgeGateTrigger.Release, {}],
      [JudgeGateTrigger.Schedule, {}],
      [JudgeGateTrigger.Protected, {}],
      [JudgeGateTrigger.Local, { CI: "true", GITHUB_EVENT_NAME: "push" }],
    ] as const) {
      mocks.baselineSourceOf.mockReturnValue(baselineOf(section({})));
      mocks.surfacesOfFound.mockClear();

      const [only] = await decide(trigger, env);

      expect(only?.isAffected, trigger).toBe(true);
      expect(only?.reasons, trigger).toEqual([]);
      expect(mocks.surfacesOfFound, trigger).not.toHaveBeenCalled();
    }
  });

  it("refuses a run that is not a person's own terminal and names no base-ref: the working tree's baselines are not trusted there", async () => {
    mocks.baselineSourceOf.mockReturnValue(baselineOf({ kind: "none", tier: "full" }));

    await expect(decide(JudgeGateTrigger.PullRequest, {})).rejects.toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        "option --affected needs a <base-ref> here: only a local terminal run (--trigger local) may trust the baselines in the working tree — see agboss help eval run",
    });
    await expect(decide(JudgeGateTrigger.PullRequest, {}, "main")).resolves.toHaveLength(1);
    await expect(decide(JudgeGateTrigger.Local, {})).resolves.toHaveLength(1);
  });

  it("holds a suite whose baseline in the working tree is not the one at the ref, outside a person's own run only", async () => {
    mocks.surfacesOfFound.mockResolvedValue([surface("suite-policy:s", "p")]);
    const runtime = {
      coreVersion: "1.2.3",
      lockfileDigest: "lock",
      projectPolicy: "policy-hash",
      targetDigest: "target-digest",
    };
    mocks.baselineSourceOf.mockReturnValue(
      baselineOf(section({ "suite-policy:s": "p" }, runtime), {
        ref: "main",
        isModifiedSinceRef: true,
      }),
    );

    const unattended = await decide(JudgeGateTrigger.PullRequest, {}, "main");
    const person = await decide(JudgeGateTrigger.Local, {}, "main");

    expect(unattended[0]).toMatchObject({
      isAffected: true,
      reasons: [{ code: "baseline-modified" }],
    });
    expect(person[0]).toMatchObject({ isAffected: false, reasons: [] });

    mocks.baselineSourceOf.mockReturnValue(
      baselineOf(section({ "suite-policy:s": "p" }, runtime), {
        ref: "main",
        isModifiedSinceRef: false,
      }),
    );
    expect((await decide(JudgeGateTrigger.PullRequest, {}, "main"))[0]?.isAffected).toBe(false);
  });

  it("reads the trigger of the run from the process's own environment, and takes a release or a schedule as it is in a CI", async () => {
    mocks.baselineSourceOf.mockReturnValue(baselineOf({ kind: "none", tier: "full" }));
    const ci = { CI: "true", GITHUB_EVENT_NAME: "push" };

    const release = await decide(JudgeGateTrigger.Release, ci);
    const pullRequest = await decide(
      JudgeGateTrigger.PullRequest,
      { CI: "true", GITHUB_EVENT_NAME: "pull_request" },
      "main",
    );

    expect(release[0]?.reasons).toEqual([]);
    expect(pullRequest[0]?.reasons.map((reason) => reason.code)).toEqual(["no-baseline"]);
  });
});
