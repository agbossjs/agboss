/**
 * #1476: `runMatrix` and `buildProfiles` read on their own — the collaborators (the build, the Judge Gate, the replay session
 * and the suite run) are given, so the cap's reach over profiles and suites, what each profile is handed and what it warns of
 * are each seen, with no application and no model.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Class } from "@agboss/core";
import {
  JudgeGateTrigger,
  ProfileError,
  ProfileErrorReason,
  SpendMeter,
} from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { NOT_ATTESTED } from "../../src/eval/cache-attestation.js";
import { ProfileStatus } from "../../src/eval/matrix-budget.js";
import {
  buildProfiles,
  closeProfiles,
  runMatrix,
  type MatrixInput,
} from "../../src/eval/run-matrix.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const core = {
  runSuiteOn: vi.fn<(...args: unknown[]) => unknown>(),
  refuseLiveRepeats: vi.fn<(...args: unknown[]) => unknown>(),
};
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  runSuiteOn: (...args: unknown[]) => core.runSuiteOn(...args),
  refuseLiveRepeats: (...args: unknown[]) => core.refuseLiveRepeats(...args),
}));
const buildOf = vi.fn<(...args: unknown[]) => unknown>();
vi.mock("../../src/eval/run-shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/eval/run-shared.js")>()),
  buildOf: (...args: unknown[]) => buildOf(...args),
}));
const gateWarningsOf = vi.fn<(...args: unknown[]) => unknown>();
vi.mock("../../src/eval/judge-gate-cli.js", () => ({
  gateWarningsOf: (...args: unknown[]) => gateWarningsOf(...args),
}));
const replaySessionOf = vi.fn<(...args: unknown[]) => unknown>();
vi.mock("../../src/eval/replay-cli.js", () => ({
  replaySessionOf: (...args: unknown[]) => replaySessionOf(...args),
}));

const contextOf = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval matrix",
    values,
    positionals: ["matrix"],
    io: { cwd: "/", env: {} },
    say: () => undefined,
    warn: () => undefined,
  });

const appOf = (warnings: string[] = []) => ({ close: vi.fn(() => Promise.resolve()), warnings });
/** The `close` spy of a built application of `buildOfProfile`. */
const closeOf = (built: object): Mock => asFixture<{ app: { close: Mock } }>(built).app.close;
const buildOfProfile = (profile: string, warnings: string[] = []) => ({
  profile,
  built: asFixture<MatrixInput["builds"][number]["built"]>({ app: appOf(warnings) }),
});
const suiteOf = (name: string) =>
  asFixture<MatrixInput["suites"][number]>({ name, suite: Object, file: `${name}.ts` });

/** A suite's run that spends `usd` on the meter it was handed. */
const spending =
  (usd: number, tokens = 0, extra: object = {}) =>
  (...args: unknown[]): Promise<unknown> => {
    const [, suite, options] = asFixture<[unknown, { name: string }, { meter?: SpendMeter }]>(args);
    options.meter?.charge({ usd, tokens });
    return Promise.resolve({ suite: suite.name, cases: [], ...extra });
  };

const inputOf = (
  values: OptionValues,
  builds: MatrixInput["builds"],
  suites: string[],
  replay: MatrixInput["replay"] = { ttlMs: 0, attested: NOT_ATTESTED },
): MatrixInput => ({
  context: contextOf(values),
  loaded: asFixture<MatrixInput["loaded"]>({
    application: Object,
    path: { file: "/app.ts" },
    starts: [],
  }),
  builds,
  suites: suites.map(suiteOf),
  concurrency: 1,
  trigger: JudgeGateTrigger.Local,
  replay,
});

beforeEach(() => {
  for (const mock of [...Object.values(core), buildOf, gateWarningsOf, replaySessionOf])
    mock.mockReset();
  gateWarningsOf.mockResolvedValue([]);
});

describe("buildProfiles", () => {
  it("builds each profile's application, in order, under --profile of its own", async () => {
    const [one, two] = [buildOfProfile("a").built, buildOfProfile("b").built];
    buildOf.mockResolvedValueOnce(one).mockResolvedValueOnce(two);
    const application = asFixture<Class>(Object);

    const builds = await buildProfiles(contextOf({ profiles: "a,b" }), application, ["a", "b"]);

    expect(builds.map((found) => [found.profile, found.built])).toEqual([
      ["a", one],
      ["b", two],
    ]);
    expect(
      buildOf.mock.calls.map((call) => [
        (call[0] as CommandContext).values.profile,
        call[1],
        call[2],
      ]),
    ).toEqual([
      ["a", application, undefined],
      ["b", application, undefined],
    ]);
  });

  it("a name that is no profile is a usage error that names it, and what was built is closed", async () => {
    const built = buildOfProfile("a").built;
    buildOf
      .mockResolvedValueOnce(built)
      .mockRejectedValueOnce(
        new ProfileError({ reason: ProfileErrorReason.Unknown, message: 'no profile "ghost"' }),
      );

    const error = await buildProfiles(contextOf(), asFixture<Class>(Object), ["a", "ghost"]).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(CliError);
    expect([(error as CliError).kind, (error as CliError).code]).toEqual([
      "usage",
      "usage.option-value",
    ]);
    expect((error as CliError).message).toBe(
      'option --profiles names "ghost": no profile "ghost" — see agboss help eval matrix',
    );
    expect(closeOf(built)).toHaveBeenCalledTimes(1);
  });

  it("any other failure of a build is the build's own, never made a usage error", async () => {
    const failure = new Error("the database is down");
    buildOf.mockRejectedValueOnce(failure);

    await expect(buildProfiles(contextOf(), asFixture<Class>(Object), ["a", "b"])).rejects.toBe(
      failure,
    );
  });

  it("closeProfiles closes every application", async () => {
    const builds = [buildOfProfile("a"), buildOfProfile("b")];

    await closeProfiles(builds);

    for (const one of builds) expect(closeOf(one.built)).toHaveBeenCalledTimes(1);
  });
});

describe("runMatrix under one cap", () => {
  it("a live suite whose effects every profile would repeat is refused before the first run (#884)", async () => {
    core.refuseLiveRepeats.mockImplementation(() => {
      throw new Error("eval.live-repeats-effect");
    });
    const input = inputOf({}, [buildOfProfile("base"), buildOfProfile("next")], ["s1"]);

    await expect(runMatrix(input)).rejects.toThrow("eval.live-repeats-effect");
    expect(core.refuseLiveRepeats.mock.calls).toEqual([[Object, Object, 2]]);
    expect(core.runSuiteOn).not.toHaveBeenCalled();
  });

  it("every profile draws on one meter and one pool of workers, each run under its own profile", async () => {
    core.runSuiteOn.mockImplementation(spending(0.1));

    const ran = await runMatrix(
      inputOf({ "max-spend": "5" }, [buildOfProfile("base"), buildOfProfile("next")], ["s1", "s2"]),
    );

    expect(core.runSuiteOn).toHaveBeenCalledTimes(4);
    const optionsOf = core.runSuiteOn.mock.calls.map(
      (call) => call[2] as { meter: SpendMeter; workers: unknown; profile: string },
    );
    expect(optionsOf.map((one) => one.profile)).toEqual(["base", "base", "next", "next"]);
    expect(new Set(optionsOf.map((one) => one.meter)).size).toBe(1);
    expect(new Set(optionsOf.map((one) => one.workers)).size).toBe(1);
    expect(ran.runs.map((one) => [one.profile, one.status, one.reports.length])).toEqual([
      ["base", ProfileStatus.Complete, 2],
      ["next", ProfileStatus.Complete, 2],
    ]);
    expect(ran.budget).toMatchObject({ maxSpendUsd: 5 });
    expect(ran.budget?.spentUsd).toBeCloseTo(0.4, 10);
  });

  it("no limit, no meter, no budget", async () => {
    core.runSuiteOn.mockImplementation(spending(1));

    const ran = await runMatrix(
      inputOf({}, [buildOfProfile("base"), buildOfProfile("next")], ["s1"]),
    );

    expect(ran.budget).toBeUndefined();
    expect((core.runSuiteOn.mock.calls[0]?.[2] as { meter?: unknown }).meter).toBeUndefined();
  });

  it("a cap reached by a suite stops the suites after it and the profiles after them: nothing starts", async () => {
    core.runSuiteOn.mockImplementation(spending(1));

    const ran = await runMatrix(
      inputOf(
        { "max-spend": "1" },
        [buildOfProfile("base"), buildOfProfile("next"), buildOfProfile("last")],
        ["s1", "s2"],
      ),
    );

    expect(core.runSuiteOn).toHaveBeenCalledTimes(1);
    expect(gateWarningsOf).toHaveBeenCalledTimes(1);
    expect(ran.runs.map((one) => [one.profile, one.status, one.reports.length])).toEqual([
      ["base", ProfileStatus.CutShort, 1],
      ["next", ProfileStatus.Skipped, 0],
      ["last", ProfileStatus.Skipped, 0],
    ]);
    expect(ran.runs[1]).toEqual({
      profile: "next",
      status: ProfileStatus.Skipped,
      reports: [],
      warnings: [],
    });
    expect(ran.budget?.exceeded).toBe("spend");
  });

  it("a token cap is the same cap; a cap of 0 starts nothing", async () => {
    core.runSuiteOn.mockImplementation(spending(0, 10));
    const tokens = await runMatrix(
      inputOf({ "max-tokens": "10" }, [buildOfProfile("a"), buildOfProfile("b")], ["s1"]),
    );
    core.runSuiteOn.mockClear();
    const none = await runMatrix(inputOf({ "max-spend": "0" }, [buildOfProfile("a")], ["s1"]));

    expect(tokens.runs.map((one) => one.status)).toEqual([
      ProfileStatus.Complete,
      ProfileStatus.Skipped,
    ]);
    expect(none.runs.map((one) => one.status)).toEqual([ProfileStatus.Skipped]);
    expect(core.runSuiteOn).not.toHaveBeenCalled();
  });

  it("a profile whose last run met the cap exactly is complete, and the next profile is still skipped", async () => {
    core.runSuiteOn.mockImplementation(spending(1));

    const ran = await runMatrix(
      inputOf({ "max-spend": "1" }, [buildOfProfile("a"), buildOfProfile("b")], ["only"]),
    );

    expect(ran.runs.map((one) => one.status)).toEqual([
      ProfileStatus.Complete,
      ProfileStatus.Skipped,
    ]);
  });
});

describe("what each profile is handed and warns of", () => {
  it("the Judge Gate runs per profile and suite on that profile's application, its warnings and the application's prefixed by the profile", async () => {
    core.runSuiteOn.mockImplementation(spending(0));
    gateWarningsOf.mockResolvedValueOnce(["judge: low recall"]).mockResolvedValueOnce([]);
    const builds = [buildOfProfile("base", ["[app.warning] one"]), buildOfProfile("next")];

    const ran = await runMatrix(inputOf({}, builds, ["s1"]));

    expect(
      gateWarningsOf.mock.calls.map((call) => [
        (call[0] as CommandContext).values.profile,
        call[1],
        (call[2] as { name: string }).name,
        call[4],
      ]),
    ).toEqual([
      ["base", builds[0]?.built, "s1", "local"],
      ["next", builds[1]?.built, "s1", "local"],
    ]);
    expect(ran.runs.map((one) => one.warnings)).toEqual([
      ["base: [app.warning] one", "base: judge: low recall"],
      [],
    ]);
  });

  it("the judge's family is read per profile from what the run ran on", async () => {
    core.runSuiteOn.mockImplementation(
      spending(0, 0, {
        models: [{ component: "agent", model: "openai/gpt-6" }],
        judges: [{ component: "judge", model: "openai/gpt-6-mini" }],
      }),
    );

    const ran = await runMatrix(inputOf({}, [buildOfProfile("next")], ["s1"]));

    expect(ran.runs[0]?.warnings).toHaveLength(1);
    expect(ran.runs[0]?.warnings[0]).toContain(
      "[judge.same-model-family] profile next, Object: judge judge",
    );
  });

  it("a replay window opens one session per profile, handed to that profile's runs; none without one", async () => {
    core.runSuiteOn.mockImplementation(spending(0));
    const sessions = [{ id: "one" }, { id: "two" }];
    replaySessionOf.mockResolvedValueOnce(sessions[0]).mockResolvedValueOnce(sessions[1]);
    const attested = asFixture<MatrixInput["replay"]["attested"]>({ isAttested: true });
    const input = inputOf({}, [buildOfProfile("a"), buildOfProfile("b")], ["s1"], {
      ttlMs: 5000,
      attested,
    });

    await runMatrix(input);

    expect(
      replaySessionOf.mock.calls.map((call) => [
        (call[0] as CommandContext).values.profile,
        call[1],
        call[2],
        call[3],
      ]),
    ).toEqual([
      ["a", input.loaded, input.suites, { ttlMs: 5000, chaos: undefined, attested }],
      ["b", input.loaded, input.suites, { ttlMs: 5000, chaos: undefined, attested }],
    ]);
    expect(
      core.runSuiteOn.mock.calls.map((call) => (call[2] as { replay: unknown }).replay),
    ).toEqual(sessions);
    core.runSuiteOn.mockClear();
    replaySessionOf.mockClear();

    await runMatrix(inputOf({}, [buildOfProfile("a")], ["s1"]));

    expect(replaySessionOf).not.toHaveBeenCalled();
    expect((core.runSuiteOn.mock.calls[0]?.[2] as { replay?: unknown }).replay).toBeUndefined();
  });
});
