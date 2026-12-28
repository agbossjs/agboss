/**
 * #1664: `agboss eval certify` — one certificate file for each judge the strict gate finds reliable, and none left, new or old, for one it
 * does not, whatever stops the command. The gate itself runs in `packages/agboss/tests/reflection/certify.test.ts`; here it is given.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SpendMeter } from "@agboss/core/internal";
import { JudgeFixtureKind, JudgeGateOutcome } from "@agboss/core/eval";
import type { CommandContext } from "../../src/cli/context.js";
import type { CliError } from "../../src/cli/errors.js";

const core = {
  loadEvalSuites: vi.fn(),
  checkEvalSuite: vi.fn(),
  modelJudgesOf: vi.fn(),
  certifiedJudgeOf: vi.fn(),
};
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  loadEvalSuites: (...args: unknown[]) => core.loadEvalSuites(...args) as unknown,
  checkEvalSuite: (...args: unknown[]) => core.checkEvalSuite(...args) as unknown,
  modelJudgesOf: (...args: unknown[]) => core.modelJudgesOf(...args) as unknown,
  certifiedJudgeOf: (...args: unknown[]) => core.certifiedJudgeOf(...args) as unknown,
}));
const loadCliApplication = vi.fn();
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: (...args: unknown[]) => loadCliApplication(...args) as unknown,
}));
const analyse = vi.fn();
vi.mock("../../src/eval/approve-analysis.js", () => ({
  analyse: (...args: unknown[]) => analyse(...args) as unknown,
}));
const buildOf = vi.fn();
vi.mock("../../src/eval/run-shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/eval/run-shared.js")>()),
  buildOf: (...args: unknown[]) => buildOf(...args) as unknown,
}));
const requireSignedFixtures = vi.fn();
const fixturesFileOf = vi.fn();
vi.mock("../../src/eval/judge-gate-fixtures.js", () => ({
  requireSignedFixtures: (...args: unknown[]) => requireSignedFixtures(...args) as unknown,
  fixturesFileOf: (...args: unknown[]) => fixturesFileOf(...args) as unknown,
}));

const { evalCertifyCommand } = await import("../../src/eval/certify-cli.js");

class DeskStart {
  readonly isDoor = true;
}

/** A class that stands for one the command only hands on. */
class SomeClass {
  readonly isHandedOn = true;
}
const SUITE = {
  name: "desk-eval-suite",
  file: "/project/eval-suites/desk.eval-suite.ts",
  suite: {},
};
const FIXTURES = Object.values(JudgeFixtureKind).flatMap((kind) =>
  Array.from({ length: 10 }, (_, index) => ({ id: `${kind}-${String(index)}`, kind })),
);

/** A judge of the suite: declared with a prompt, or asking the model in its own code. */
const judge = (name: string, isDeclared = true) => ({
  cls: SomeClass,
  meta: { name, ...(isDeclared ? { prompt: "The answer is polite." } : {}) },
});

const CERTIFICATE = {
  judgeId: "tone-judge",
  model: "test/judge",
  promptCriteriaHash: "a".repeat(64),
  agreementScore: 0.9,
  calibratedAt: "2026-12-24T00:00:00.000Z",
};
const report = (outcome: JudgeGateOutcome) => ({
  outcome,
  problems: outcome === JudgeGateOutcome.Reliable ? [] : [{ code: "judge.kappa", message: "low" }],
  warnings: ["close to the limit"],
  wrongFixtures: [],
});
const reliable = { report: report(JudgeGateOutcome.Reliable), certificate: CERTIFICATE };
const unreliable = { report: report(JudgeGateOutcome.Unreliable), certificate: undefined };

let cwd: string;
let said: string[];
let warned: string[];
const close = vi.fn(() => Promise.resolve());

const run = (values: Record<string, string | undefined> = { out: "judges" }) => {
  const context: CommandContext = {
    ...{ command: "eval certify", positionals: ["certify"], values, json: false },
    io: {
      stdout: { write: () => true },
      stderr: { write: () => true },
      ...{ cwd, env: { TONE: "polite" }, registerTypeScript: false },
    },
    say: (line) => said.push(line),
    warn: (line) => warned.push(line),
  };
  return evalCertifyCommand(context);
};
const refused = async (values?: Record<string, string | undefined>): Promise<CliError> =>
  run(values).then(
    () => {
      throw new Error("the command passed");
    },
    (caught: unknown) => caught as CliError,
  );
const fileOf = (name: string) => join(cwd, "judges", `${name}.desk-workflow.json`);
const stale = (...names: string[]) => {
  mkdirSync(join(cwd, "judges"));
  for (const name of names) writeFileSync(fileOf(name), "{}");
};

beforeEach(() => {
  vi.clearAllMocks();
  cwd = mkdtempSync(join(tmpdir(), "agboss-certify-"));
  said = [];
  warned = [];
  loadCliApplication.mockResolvedValue({
    application: SomeClass,
    starts: [{ component: DeskStart, workflow: "desk-workflow" }],
  });
  core.loadEvalSuites.mockResolvedValue([SUITE]);
  core.checkEvalSuite.mockReturnValue({ start: DeskStart });
  core.modelJudgesOf.mockReturnValue([judge("tone-judge")]);
  core.certifiedJudgeOf.mockResolvedValue(reliable);
  analyse.mockResolvedValue({ trust: {}, statuses: [], surfaces: new Map() });
  fixturesFileOf.mockReturnValue({ fixtures: FIXTURES, part: "p" });
  requireSignedFixtures.mockReturnValue(undefined);
  buildOf.mockResolvedValue({ app: { close } });
});

describe("agboss eval certify", () => {
  it("writes the certificate of a reliable judge, asked as production asks it, and closes the application", async () => {
    const outcome = await run();

    expect(JSON.parse(readFileSync(fileOf("tone-judge"), "utf8"))).toEqual(CERTIFICATE);
    expect(readdirSync(join(cwd, "judges"))).toHaveLength(1);
    expect(outcome.created).toEqual([fileOf("tone-judge")]);
    expect(outcome.warnings).toEqual(["tone-judge: close to the limit"]);
    expect(said).toEqual([
      `certified tone-judge for desk-workflow (κ 0.90): ${fileOf("tone-judge")}`,
    ]);
    expect(warned).toEqual([]);
    expect(requireSignedFixtures).toHaveBeenCalledWith(SUITE.file, ["tone-judge"], expect.any(Map));
    expect(outcome.result).toEqual({
      ...{ suite: "desk-eval-suite", workflow: "desk-workflow", spentUsd: 0, spentTokens: 0 },
      certificates: [{ judge: "tone-judge", certificate: CERTIFICATE }],
    });
    expect(core.certifiedJudgeOf.mock.calls[0]?.[1]).toMatchObject({
      workflow: "desk-workflow",
      fixtures: FIXTURES,
      options: { processEnv: { TONE: "polite" } },
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it("a judge that is not reliable: exit 8, no certificate and the older one gone; another judge's is written", async () => {
    core.modelJudgesOf.mockReturnValue([judge("tone-judge"), judge("fact-judge")]);
    core.certifiedJudgeOf.mockResolvedValueOnce(unreliable);
    stale("tone-judge", "other-judge");

    expect(await refused()).toMatchObject({
      kind: "eval-blocked",
      code: "eval.judge-unreliable",
      message: expect.stringContaining("tone-judge") as string,
    });

    expect(existsSync(fileOf("tone-judge"))).toBe(false);
    expect(existsSync(fileOf("fact-judge"))).toBe(true);
    expect(existsSync(fileOf("other-judge"))).toBe(true); // no judge of this suite
    expect(close).toHaveBeenCalledOnce();
  });

  it("a limit that was reached is what the refusal says, with what was spent", async () => {
    core.modelJudgesOf.mockReturnValue([judge("tone-judge"), judge("fact-judge")]);
    core.certifiedJudgeOf.mockImplementation((_built, request: { meter: SpendMeter }) => {
      request.meter.charge({ usd: 0.5, tokens: 70 });
      return Promise.resolve({ ...unreliable, report: report(JudgeGateOutcome.Inconclusive) });
    });

    const error = await refused({ out: "judges", "max-spend": "0.5" });

    expect(error.kind).toBe("eval-blocked");
    expect(error.code).toBe("eval.budget-exceeded");
    expect(error.message).toContain("$1.0000, 140 tokens spent");
    expect(error.message).toContain("tone-judge, fact-judge");
  });

  it("throws when certifiedJudgeOf returns undefined and closes the application", async () => {
    core.certifiedJudgeOf.mockResolvedValueOnce(undefined);

    await expect(run()).rejects.toThrow("tone-judge has no criterion to certify");
    expect(close).toHaveBeenCalledOnce();
  });

  it("a limit reached by the last call of a reliable judge refuses nothing", async () => {
    core.certifiedJudgeOf.mockImplementation((_built, request: { meter: SpendMeter }) => {
      request.meter.charge({ usd: 0, tokens: 70 });
      return Promise.resolve(reliable);
    });

    expect((await run({ out: "judges", "max-tokens": "70" })).result).toMatchObject({
      spentTokens: 70,
    });
  });

  it.each([
    [
      "too few fixtures",
      () => fixturesFileOf.mockReturnValue({ fixtures: [] }),
      "judge.unapproved-fixtures",
    ],
    [
      "fixtures that are not the signed ones",
      () =>
        requireSignedFixtures.mockImplementation(() => {
          throw Object.assign(new Error("unsigned"), { code: "eval.judge-fixtures-unsigned" });
        }),
      "eval.judge-fixtures-unsigned",
    ],
  ])("%s: no model is called and the older certificate is gone", async (_name, given, code) => {
    given();
    stale("tone-judge");

    expect((await refused()).code).toBe(code);
    expect(buildOf).not.toHaveBeenCalled();
    expect(existsSync(fileOf("tone-judge"))).toBe(false);
  });

  it("a judge that asks the model in its own code is named and left out beside others, refused alone", async () => {
    core.modelJudgesOf.mockReturnValue([
      judge("code-a", false),
      judge("code-b", false),
      judge("tone-judge"),
    ]);
    await run();
    expect(core.certifiedJudgeOf).toHaveBeenCalledOnce();
    expect(warned).toEqual([
      expect.stringMatching(/code-a, code-b.*@Judge\(\{ model, prompt \}\)/),
    ]);
    expect(warned[0]).not.toContain("tone-judge");

    core.modelJudgesOf.mockReturnValue([judge("code-judge", false)]);
    const alone = await refused();
    expect(alone).toMatchObject({ kind: "eval-blocked", code: "eval.nothing-to-certify" });
    expect(alone.message).toContain("@Judge({ model, prompt })");

    core.modelJudgesOf.mockReturnValue([]);
    expect((await refused()).message).toContain("no judge with a model");
  });

  it("a suite of one node and a missing --out are usage errors that touch no file", async () => {
    stale("tone-judge");
    const missingOut = await refused({});
    expect(missingOut).toMatchObject({ kind: "usage", code: "usage.option-missing" });
    expect(missingOut.message).toContain("option --out <dir> is required");
    expect(missingOut.message).toContain("agboss help eval certify");
    expect(loadCliApplication).not.toHaveBeenCalled();

    core.checkEvalSuite.mockReturnValue({ start: SomeClass });
    const singleNode = await refused();
    expect(singleNode).toMatchObject({ kind: "usage", code: "usage.option-value" });
    expect(singleNode.message).toContain(
      "desk-eval-suite is a suite of one node: a judge is certified for the runs of a workflow, by a suite of its start",
    );
    expect(singleNode.message).toContain("agboss help eval certify");
    expect(existsSync(fileOf("tone-judge"))).toBe(true);
  });

  it("accepts a judge name whose certificate filename is exactly MAX_NAME_BYTES", async () => {
    const exactName = "j".repeat(255 - 17 - ".desk-workflow.json".length);
    core.modelJudgesOf.mockReturnValue([judge(exactName)]);

    const outcome = await run();

    expect(outcome.created).toEqual([fileOf(exactName)]);
  });

  it.each(["../tone-judge", "tone/judge", "tone.judge", "Tone-Judge", "", "j".repeat(230)])(
    "a judge named %j names no file: refused before anything is removed or paid",
    async (name) => {
      core.modelJudgesOf.mockReturnValue([judge("tone-judge"), judge(name)]);
      stale("tone-judge");
      const outside = join(cwd, "tone-judge.desk-workflow.json");
      writeFileSync(outside, "{}");

      expect(await refused()).toMatchObject({
        ...{ kind: "language", code: "eval.judge-name-no-file" },
        message: expect.stringContaining(JSON.stringify(name)) as string,
        advice: { hint: 'give it a short kebab-case name: @Judge({ name: "tone-judge" })' },
      });

      expect(existsSync(fileOf("tone-judge"))).toBe(true);
      expect(existsSync(outside)).toBe(true);
      expect(analyse).not.toHaveBeenCalled();
    },
  );

  it("a limit that is no number names this command", async () => {
    expect((await refused({ out: "judges", "max-spend": "much" })).message).toContain(
      "agboss help eval certify",
    );
  });
});
