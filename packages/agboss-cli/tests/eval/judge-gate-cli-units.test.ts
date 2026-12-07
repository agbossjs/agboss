/**
 * #871, decision 96: the Judge Gate before `eval run` — the ttl a run may reuse a verdict for, the trigger of the run, the
 * block of a judge that may not score, the store of verdicts in the working tree, and what the gate does with the
 * suite's judges, the collaborators given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JudgeGateTrigger, ItemState } from "@agboss/core/internal";
import { JudgeGateOutcome, JudgeGateProfile } from "@agboss/core/eval";
import type { CliIo, CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const core = {
  checkEvalSuite: vi.fn(),
  modelJudgesOf: vi.fn(),
  gateSuiteJudges: vi.fn(),
  unapprovedFixtureProblems: vi.fn(),
};
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  checkEvalSuite: (...args: unknown[]) => core.checkEvalSuite(...args) as unknown,
  modelJudgesOf: (...args: unknown[]) => core.modelJudgesOf(...args) as unknown,
  gateSuiteJudges: (...args: unknown[]) => core.gateSuiteJudges(...args) as unknown,
  unapprovedFixtureProblems: (...args: unknown[]) =>
    core.unapprovedFixtureProblems(...args) as unknown,
}));
const analyse = vi.fn();
vi.mock("../../src/eval/approve-analysis.js", () => ({
  analyse: (...args: unknown[]) => analyse(...args) as unknown,
}));
const policyTextOf = vi.fn();
vi.mock("../../src/eval/policy-text.js", () => ({
  policyTextOf: (...args: unknown[]) => policyTextOf(...args) as unknown,
}));
const attestedCacheFor = vi.fn();
vi.mock("../../src/eval/cache-attestation.js", () => ({
  attestedCacheFor: (...args: unknown[]) => attestedCacheFor(...args) as unknown,
}));
const storeOf = vi.fn();
vi.mock("../../src/eval/judge-gate-store.js", () => ({
  storeOf: (...args: unknown[]) => storeOf(...args) as unknown,
}));
const requireSignedFixtures = vi.fn();
const fixturesFileOf = vi.fn();
vi.mock("../../src/eval/judge-gate-fixtures.js", () => ({
  requireSignedFixtures: (...args: unknown[]) => requireSignedFixtures(...args) as unknown,
  fixturesFileOf: (...args: unknown[]) => fixturesFileOf(...args) as unknown,
}));

const {
  blockOf,
  coverageProblemsOf,
  DEFAULT_LOCAL_TTL_MS,
  gateWarningsOf,
  isGateSkipped,
  judgeGateOf,
  policyTtlOf,
  runsOf,
  triggerOf,
  ttlOf,
} = await import("../../src/eval/judge-gate-cli.js");

const contextOf = (values: OptionValues = {}, io: Partial<CliIo> = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval run",
    values,
    positionals: [],
    io: { cwd: "/", env: {}, stdinIsTTY: false, ...io },
    say: () => undefined,
    warn: () => undefined,
  });

const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};

beforeEach(() => {
  for (const mock of [
    ...Object.values(core),
    analyse,
    requireSignedFixtures,
    fixturesFileOf,
    policyTextOf,
    attestedCacheFor,
    storeOf,
  ])
    mock.mockReset();
});

describe("the ttl a run may reuse a verdict for", () => {
  const HOUR = 3_600_000;

  it("is 24 hours for a local run when nothing says otherwise", () => {
    expect(DEFAULT_LOCAL_TTL_MS).toBe(24 * HOUR);
    expect(policyTtlOf(undefined)).toBe(24 * HOUR);
    expect(policyTtlOf("signing:\n  mode: ssh-key\n")).toBe(24 * HOUR);
    expect(policyTtlOf("")).toBe(24 * HOUR);
  });

  it("is what gates.yaml says: eval.judgeGateTtl before the project-wide line", () => {
    expect(policyTtlOf("eval:\n  judgeGateTtl: 30m\n")).toBe(1_800_000);
    expect(policyTtlOf("judgeGateTtl: 2h\n")).toBe(2 * HOUR);
    expect(policyTtlOf("judgeGateTtl: 2h\neval:\n  judgeGateTtl: 7d\n")).toBe(7 * 24 * HOUR);
    expect(policyTtlOf("judgeGateTtl: 5m\n")).toBe(300_000);
  });

  it("is 0, never the default, where gates.yaml says something that is no duration", () => {
    expect(policyTtlOf("judgeGateTtl: 0\n")).toBe(0);
    expect(policyTtlOf("judgeGateTtl: soon\n")).toBe(0);
    expect(policyTtlOf("eval:\n  judgeGateTtl: 12\n")).toBe(0);
  });

  it("is the option's duration for a local run, and 0 for every gate: the cache is trusted by a person's own run only", () => {
    const root = "/p";
    policyTextOf.mockReturnValue("judgeGateTtl: 2h\n");
    const given = contextOf({ "judge-gate-ttl": "30m" });

    expect(ttlOf(given, root, JudgeGateTrigger.Local)).toBe(1_800_000);
    for (const trigger of [
      JudgeGateTrigger.PullRequest,
      JudgeGateTrigger.Protected,
      JudgeGateTrigger.Release,
      JudgeGateTrigger.Schedule,
    ])
      expect(ttlOf(given, root, trigger), trigger).toBe(0);
    expect(ttlOf(contextOf(), root, JudgeGateTrigger.Local)).toBe(2 * HOUR);
    expect(ttlOf(contextOf({ "judge-gate-ttl": "0" }), root, JudgeGateTrigger.Local)).toBe(0);
    expect(policyTextOf).toHaveBeenCalledWith(expect.anything(), "/p", JudgeGateTrigger.Local);
  });

  it("is, for a pull request, the policy's ttl up to a day where an attester signed the cache, and 0 where none did", () => {
    policyTextOf.mockReturnValue("judgeGateTtl: 7d\n");
    const context = contextOf();

    expect(ttlOf(context, "/p", JudgeGateTrigger.PullRequest)).toBe(0);
    expect(ttlOf(context, "/p", JudgeGateTrigger.PullRequest, true)).toBe(24 * HOUR);
    policyTextOf.mockReturnValue("judgeGateTtl: 30m\n");
    expect(ttlOf(context, "/p", JudgeGateTrigger.PullRequest, true)).toBe(1_800_000);
    for (const trigger of [
      JudgeGateTrigger.Protected,
      JudgeGateTrigger.Release,
      JudgeGateTrigger.Schedule,
    ])
      expect(ttlOf(context, "/p", trigger, true), trigger).toBe(0);
  });

  it("is refused when the option is no duration, naming what it got", () => {
    const error = refusal(() =>
      ttlOf(contextOf({ "judge-gate-ttl": "soon" }), "/p", JudgeGateTrigger.Local),
    );

    expect([error.kind, error.code]).toEqual(["usage", "usage.option-value"]);
    expect(error.message).toBe(
      'option --judge-gate-ttl needs a duration (30m, 24h, 7d) or 0, got "soon" — see agboss help eval run',
    );
  });
});

describe("how many times a judge is run on its fixtures", () => {
  it("is once, or the whole number the option names", () => {
    expect(runsOf(contextOf())).toBe(1);
    expect(runsOf(contextOf({ "judge-gate-runs": "1" }))).toBe(1);
    expect(runsOf(contextOf({ "judge-gate-runs": "3" }))).toBe(3);
  });

  it("is refused for anything else, naming what it got", () => {
    for (const given of ["0", "-1", "1.5", "two", ""]) {
      const error = refusal(() => runsOf(contextOf({ "judge-gate-runs": given })));

      expect([error.kind, error.code], given).toEqual(["usage", "usage.option-value"]);
      expect(error.message).toBe(
        `option --judge-gate-runs needs a whole number from 1, got "${given}" — see agboss help eval run`,
      );
    }
  });
});

describe("the trigger of a run", () => {
  it("is a person's own, local, only with --trigger local on a terminal outside CI", () => {
    expect(triggerOf(contextOf({ trigger: "local" }, { stdinIsTTY: true }))).toBe(
      JudgeGateTrigger.Local,
    );
    expect(triggerOf(contextOf({ trigger: "local" }, { stdinIsTTY: false }))).toBe(
      JudgeGateTrigger.PullRequest,
    );
    expect(triggerOf(contextOf({}, { stdinIsTTY: true }))).toBe(JudgeGateTrigger.PullRequest);
  });

  it("is read from the trusted environment, not the process's own", () => {
    const io = { stdinIsTTY: true, env: { GITHUB_EVENT_NAME: "release" } };

    expect(triggerOf(contextOf({}, io))).toBe(JudgeGateTrigger.Release);
    expect(triggerOf(contextOf({}, { ...io, trustedEnv: { GITHUB_EVENT_NAME: "schedule" } }))).toBe(
      JudgeGateTrigger.Schedule,
    );
    expect(
      triggerOf(contextOf({ trigger: "local" }, { stdinIsTTY: true, env: { CI: "true" } })),
    ).toBe(JudgeGateTrigger.PullRequest);
    expect(
      triggerOf(
        contextOf({ trigger: "local" }, { stdinIsTTY: true, env: { CI: "true" }, trustedEnv: {} }),
      ),
    ).toBe(JudgeGateTrigger.Local);
  });

  it("is refused for a --trigger that is not local", () => {
    const error = refusal(() => triggerOf(contextOf({ trigger: "release" })));

    expect([error.kind, error.code]).toEqual(["usage", "usage.option-value"]);
    expect(error.message).toBe(
      'option --trigger accepts only "local", got "release" — see agboss help eval run',
    );
  });
});

describe("a run that goes without the gate", () => {
  it("is asked for with --skip-judge-gate, and refused where a baseline would rest on it", () => {
    expect(isGateSkipped(contextOf())).toBe(false);
    expect(isGateSkipped(contextOf({ "skip-judge-gate": false }))).toBe(false);
    expect(isGateSkipped(contextOf({ "skip-judge-gate": true }))).toBe(true);
    expect(isGateSkipped(contextOf({ "save-baseline": "main" }))).toBe(false);

    const error = refusal(() =>
      isGateSkipped(contextOf({ "skip-judge-gate": true, "save-baseline": "main" })),
    );

    expect([error.kind, error.code]).toEqual(["usage", "usage.option-value"]);
    expect(error.message).toBe(
      "--skip-judge-gate and --save-baseline cannot be given together: a baseline rests on judges that were verified — see agboss help eval run",
    );
  });

  it("says in a warning that the run is unverified, and asks the gate nothing", async () => {
    const context = contextOf({ "skip-judge-gate": true });

    expect(
      await gateWarningsOf(
        context,
        asFixture<Parameters<typeof gateWarningsOf>[1]>({}),
        asFixture<Parameters<typeof gateWarningsOf>[2]>({}),
        asFixture<Parameters<typeof gateWarningsOf>[3]>({}),
      ),
    ).toEqual(["--skip-judge-gate: the model judges were not verified — this run is unverified"]);
    expect(core.checkEvalSuite).not.toHaveBeenCalled();
  });
});

describe("a judge that may not score", () => {
  const verdict = (
    judge: string,
    outcome: JudgeGateOutcome,
    parts: { wrong?: string[]; problems?: { code: string; message: string }[] } = {},
  ) =>
    asFixture<Parameters<typeof blockOf>[0][number]>({
      judge,
      source: "run",
      report: {
        outcome,
        wrongFixtures: parts.wrong ?? [],
        problems: parts.problems ?? [],
        warnings: [],
      },
    });

  it("is none where every judge is reliable", () => {
    expect(blockOf([])).toBeUndefined();
    expect(
      blockOf([verdict("a", JudgeGateOutcome.Reliable), verdict("b", JudgeGateOutcome.Reliable)]),
    ).toBeUndefined();
  });

  it("is the first judge that is not, as exit 8 with its problems and the fixtures it was wrong on", () => {
    const block = blockOf([
      verdict("ok", JudgeGateOutcome.Reliable),
      verdict("bad", JudgeGateOutcome.Unreliable, {
        wrong: ["f1", "f2"],
        problems: [
          { code: "judge.x", message: "missed a mustFail" },
          { code: "judge.y", message: "passed an adversarial" },
        ],
      }),
      verdict("later", JudgeGateOutcome.Inconclusive),
    ]);

    expect([block?.kind, block?.code]).toEqual(["eval-blocked", "eval.judge-unreliable"]);
    expect(block?.message).toBe(
      `judge bad is ${JudgeGateOutcome.Unreliable}: [judge.x] missed a mustFail; [judge.y] passed an adversarial (wrong on: f1, f2) — what it scores is not trusted; no agent is blamed`,
    );
  });

  it("is inconclusive under its own code, with no fixtures named where it was wrong on none", () => {
    const block = blockOf([
      verdict("meh", JudgeGateOutcome.Inconclusive, {
        problems: [{ code: "judge.z", message: "too few fixtures" }],
      }),
    ]);

    expect([block?.kind, block?.code]).toEqual(["eval-blocked", "eval.judge-inconclusive"]);
    expect(block?.message).toBe(
      `judge meh is ${JudgeGateOutcome.Inconclusive}: [judge.z] too few fixtures — what it scores is not trusted; no agent is blamed`,
    );
  });
});

describe("the coverage of the suite's judges", () => {
  const found = asFixture<Parameters<typeof coverageProblemsOf>[1]>({
    file: "/p/eval-suites/s.ts",
  });
  const judges = asFixture<Parameters<typeof coverageProblemsOf>[2]>([
    { meta: { name: "j1" } },
    { meta: { name: "j2" } },
  ]);

  beforeEach(() => {
    fixturesFileOf.mockImplementation((_file: string, judge: string) => ({
      fixtures: [`fixtures of ${judge}`],
    }));
    core.unapprovedFixtureProblems.mockImplementation((input: { judge: string }) => [
      { message: `problem of ${input.judge}` },
    ]);
  });

  it("asks of each judge whether the ledger approved it, with the fixtures its suite reads, and keeps every problem", () => {
    const analysed = asFixture<Parameters<typeof coverageProblemsOf>[0]>({
      trust: { registry: {} },
      statuses: [
        { itemId: "judge:j1", state: ItemState.Approved },
        { itemId: "judge:j2", state: ItemState.Stale },
        { itemId: "case:s/a", state: ItemState.Approved },
      ],
    });

    const problems = coverageProblemsOf(analysed, found, judges, JudgeGateProfile.Strict);

    expect(problems).toEqual([{ message: "problem of j1" }, { message: "problem of j2" }]);
    expect(core.unapprovedFixtureProblems.mock.calls).toEqual([
      [{ judge: "j1", isApproved: true, fixtures: ["fixtures of j1"] }, JudgeGateProfile.Strict],
      [{ judge: "j2", isApproved: false, fixtures: ["fixtures of j2"] }, JudgeGateProfile.Strict],
    ]);
    expect(fixturesFileOf.mock.calls).toEqual([
      ["/p/eval-suites/s.ts", "j1"],
      ["/p/eval-suites/s.ts", "j2"],
    ]);
  });

  it("says nothing of the approval of a judge when the project has no registry, and a judge with no status is not approved", () => {
    const noRegistry = asFixture<Parameters<typeof coverageProblemsOf>[0]>({
      trust: { registry: undefined },
      statuses: [{ itemId: "judge:j1", state: ItemState.Approved }],
    });
    coverageProblemsOf(noRegistry, found, judges.slice(0, 1), JudgeGateProfile.Bootstrap);
    const noStatus = asFixture<Parameters<typeof coverageProblemsOf>[0]>({
      trust: { registry: {} },
      statuses: [],
    });
    coverageProblemsOf(noStatus, found, judges.slice(0, 1), JudgeGateProfile.Bootstrap);

    expect(
      core.unapprovedFixtureProblems.mock.calls.map(
        ([input]) => (input as { isApproved: unknown }).isApproved,
      ),
    ).toEqual([undefined, false]);
  });
});

describe("the gate on a suite's judges", () => {
  const meta = { name: "suite-meta" };
  const found = asFixture<Parameters<typeof judgeGateOf>[2]>({
    file: "/p/eval-suites/s.eval-suite.ts",
    suite: "SuiteClass",
  });
  const built = asFixture<Parameters<typeof judgeGateOf>[1]>({ name: "built" });
  const application = asFixture<Parameters<typeof judgeGateOf>[3]>({ name: "App" });
  const surfaces = new Map([["judge:j1", { hash: "hash-j1" }]]);

  const reliable = (judge: string, warnings: string[] = []) => ({
    judge,
    source: "run",
    report: {
      outcome: JudgeGateOutcome.Reliable,
      wrongFixtures: [],
      problems: [],
      warnings,
    },
  });

  beforeEach(() => {
    core.checkEvalSuite.mockReturnValue(meta);
    core.modelJudgesOf.mockReturnValue([{ meta: { name: "j1" } }]);
    core.unapprovedFixtureProblems.mockReturnValue([]);
    fixturesFileOf.mockReturnValue({ fixtures: [] });
    analyse.mockResolvedValue({
      root: "/p",
      surfaces,
      statuses: [],
      trust: { registry: {} },
    });
    core.gateSuiteJudges.mockResolvedValue([reliable("j1")]);
    policyTextOf.mockReturnValue("judgeGateTtl: 2h\n");
    attestedCacheFor.mockReturnValue({ file: undefined, isAttested: false, isReadOnly: false });
    storeOf.mockImplementation(
      (root: string, ttlMs: number, file: unknown, isReadOnly: boolean) => ({
        root,
        ttlMs,
        file,
        isReadOnly,
      }),
    );
  });

  it("has nothing to say of a suite with no model judge, and analyses nothing", async () => {
    core.modelJudgesOf.mockReturnValue([]);

    expect(
      await judgeGateOf(contextOf(), built, found, application, JudgeGateTrigger.Local),
    ).toEqual({ warnings: [], verdicts: [] });
    expect(core.checkEvalSuite).toHaveBeenCalledWith(application, "SuiteClass");
    expect(core.modelJudgesOf).toHaveBeenCalledWith(meta);
    expect(analyse).not.toHaveBeenCalled();
    expect(core.gateSuiteJudges).not.toHaveBeenCalled();
  });

  it("gates the judges on the profile of the trigger: strict on a protected ref and a release, bootstrap elsewhere", async () => {
    const profiles: [JudgeGateTrigger, JudgeGateProfile][] = [
      [JudgeGateTrigger.Protected, JudgeGateProfile.Strict],
      [JudgeGateTrigger.Release, JudgeGateProfile.Strict],
      [JudgeGateTrigger.PullRequest, JudgeGateProfile.Bootstrap],
      [JudgeGateTrigger.Schedule, JudgeGateProfile.Bootstrap],
      [JudgeGateTrigger.Local, JudgeGateProfile.Bootstrap],
    ];

    for (const [trigger, profile] of profiles) {
      core.gateSuiteJudges.mockClear();
      core.unapprovedFixtureProblems.mockClear();
      await judgeGateOf(contextOf(), built, found, application, trigger);

      expect((core.gateSuiteJudges.mock.calls[0] as unknown[])[2], trigger).toMatchObject({
        profile,
      });
      expect(core.unapprovedFixtureProblems.mock.calls[0]?.[1], trigger).toBe(profile);
    }
  });

  it("passes the gate what it reads: the signed fixtures of the judges, the runs, the fixtures and surface of each judge and the store", async () => {
    await judgeGateOf(
      contextOf({ "judge-gate-runs": "2" }),
      built,
      found,
      application,
      JudgeGateTrigger.Local,
    );

    expect(requireSignedFixtures).toHaveBeenCalledWith(
      "/p/eval-suites/s.eval-suite.ts",
      ["j1"],
      surfaces,
    );
    const [builtArg, metaArg, options] = core.gateSuiteJudges.mock.calls[0] as [
      unknown,
      unknown,
      {
        runs: number;
        fixturesOf: (judge: string) => unknown;
        surfaceHashOf: (judge: string) => string;
        store: { ttlMs: number };
      },
    ];
    expect(builtArg).toBe(built);
    expect(metaArg).toBe(meta);
    expect(options.runs).toBe(2);
    expect(options.store.ttlMs).toBe(2 * 3_600_000);
    expect(options.surfaceHashOf("j1")).toBe("hash-j1");
    expect(() => options.surfaceHashOf("nobody")).toThrow("no surface for judge nobody");
    fixturesFileOf.mockReturnValueOnce({ fixtures: ["x"] });
    expect(options.fixturesOf("j1")).toEqual(["x"]);
    expect(fixturesFileOf).toHaveBeenLastCalledWith("/p/eval-suites/s.eval-suite.ts", "j1");
  });

  it("reads the cache an attester signed for a pull request, read-only, for up to a day, and none otherwise", async () => {
    const file = { files: [] };
    attestedCacheFor.mockReturnValue({ file, isAttested: true, isReadOnly: true });
    policyTextOf.mockReturnValue("judgeGateTtl: 7d\n");
    const context = contextOf();

    await judgeGateOf(context, built, found, application, JudgeGateTrigger.PullRequest);

    expect(attestedCacheFor).toHaveBeenCalledWith(context, "/p", JudgeGateTrigger.PullRequest);
    expect(storeOf).toHaveBeenCalledWith("/p", 24 * 3_600_000, file, true);

    attestedCacheFor.mockReturnValue({ file: undefined, isAttested: false, isReadOnly: false });
    await judgeGateOf(context, built, found, application, JudgeGateTrigger.PullRequest);
    expect(storeOf).toHaveBeenLastCalledWith("/p", 0, undefined, false);
  });

  it("takes the trigger from the run when none is given: a gate's cache is never read", async () => {
    await judgeGateOf(
      contextOf({ trigger: "local" }, { stdinIsTTY: true }),
      built,
      found,
      application,
    );

    expect(
      (core.gateSuiteJudges.mock.calls[0] as [unknown, unknown, { store: { ttlMs: number } }])[2]
        .store.ttlMs,
    ).toBe(2 * 3_600_000);

    core.gateSuiteJudges.mockClear();
    await judgeGateOf(contextOf(), built, found, application);

    expect(
      (core.gateSuiteJudges.mock.calls[0] as [unknown, unknown, { store: { ttlMs: number } }])[2]
        .store.ttlMs,
    ).toBe(0);
  });

  it("stops, exit 7, on judges the ledger has not approved, before any model call", async () => {
    core.unapprovedFixtureProblems.mockReturnValue([{ message: "judge j1: unapproved" }]);

    const error = await judgeGateOf(
      contextOf(),
      built,
      found,
      application,
      JudgeGateTrigger.Local,
    ).then(
      () => undefined,
      (caught: unknown) => caught as CliError,
    );

    expect([error?.kind, error?.code]).toEqual(["gate", "judge.unapproved-fixtures"]);
    expect(error?.message).toBe("[judge.unapproved-fixtures] judge j1: unapproved");
    expect(core.gateSuiteJudges).not.toHaveBeenCalled();
  });

  it("stops, exit 8, on a judge that may not score", async () => {
    core.gateSuiteJudges.mockResolvedValue([
      {
        judge: "j1",
        source: "run",
        report: {
          outcome: JudgeGateOutcome.Unreliable,
          wrongFixtures: ["f1"],
          problems: [{ code: "judge.x", message: "wrong" }],
          warnings: [],
        },
      },
    ]);

    const error = await judgeGateOf(
      contextOf(),
      built,
      found,
      application,
      JudgeGateTrigger.Local,
    ).then(
      () => undefined,
      (caught: unknown) => caught as CliError,
    );

    expect([error?.kind, error?.code]).toEqual(["eval-blocked", "eval.judge-unreliable"]);
  });

  it("returns each judge's warnings, named, and its verdict with where it came from", async () => {
    core.modelJudgesOf.mockReturnValue([{ meta: { name: "j1" } }, { meta: { name: "j2" } }]);
    core.gateSuiteJudges.mockResolvedValue([
      { ...reliable("j1", ["few fixtures", "old"]), source: "cache" },
      reliable("j2"),
    ]);

    const result = await judgeGateOf(
      contextOf(),
      built,
      found,
      application,
      JudgeGateTrigger.Local,
    );

    expect(result).toEqual({
      warnings: ["j1: few fixtures", "j1: old"],
      verdicts: [
        { judge: "j1", outcome: JudgeGateOutcome.Reliable, source: "cache" },
        { judge: "j2", outcome: JudgeGateOutcome.Reliable, source: "run" },
      ],
    });
    expect(
      await gateWarningsOf(contextOf(), built, found, application, JudgeGateTrigger.Local),
    ).toEqual(["j1: few fixtures", "j1: old"]);
    expect(requireSignedFixtures.mock.calls[0]?.[1]).toEqual(["j1", "j2"]);
  });
});
