/**
 * #871, decision 96: `eval seed-judge <Judge>` — draft fixtures written beside the suite, outside the judge's protected
 * surface; what it refuses, what it says it spent and where the drafts went. The generator is given.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    loadEvalSuites: vi.fn(),
    checkEvalSuite: vi.fn(),
    modelJudgesOf: vi.fn(),
    seedGeneratorOf: vi.fn(),
    seedJudgeDrafts: vi.fn(),
    seedWorldOf: vi.fn(),
    loadCliApplication: vi.fn(),
    buildOf: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  loadEvalSuites: lazy("loadEvalSuites"),
  checkEvalSuite: lazy("checkEvalSuite"),
  modelJudgesOf: lazy("modelJudgesOf"),
  seedGeneratorOf: lazy("seedGeneratorOf"),
  seedJudgeDrafts: lazy("seedJudgeDrafts"),
  seedWorldOf: lazy("seedWorldOf"),
}));
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: lazy("loadCliApplication"),
}));
vi.mock("../../src/eval/run-shared.js", () => ({ buildOf: lazy("buildOf") }));

const { evalSeedJudgeCommand } = await import("../../src/eval/seed-judge-cli.js");

const said: string[] = [];
const contextOf = (positionals: string[], values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval",
    values,
    positionals,
    io: { cwd: "/", env: { KEY: "v" }, registerTypeScript: false },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  });
const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );
const draft = (id: string, kind = "mustPass") => ({
  id,
  kind,
  finish: "reply",
  output: { text: id },
  task: `task ${id}`,
});

describe("eval seed-judge", () => {
  const close = vi.fn();
  const application = { name: "App" };
  let suiteFile: string;
  let drafts: string;
  let fixtures: string;
  const spent = vi.fn();

  beforeEach(() => {
    said.length = 0;
    for (const mock of [...Object.values(mocks), close, spent]) mock.mockReset();
    const root = mkdtempSync(join(tmpdir(), "agboss-seed-judge-"));
    mkdirSync(join(root, "eval-suites", "judges"), { recursive: true });
    suiteFile = join(root, "eval-suites", "desk.eval-suite.ts");
    drafts = join(root, "eval-suites", "judges", "j.fixture-drafts.jsonl");
    fixtures = join(root, "eval-suites", "judges", "j.fixtures.jsonl");
    mocks.loadCliApplication.mockResolvedValue({ application });
    mocks.loadEvalSuites.mockResolvedValue([
      { name: "other", file: join(root, "other.eval-suite.ts"), suite: "OtherSuite" },
      { name: "desk", file: suiteFile, suite: "DeskSuite" },
    ]);
    mocks.checkEvalSuite.mockImplementation((_app: unknown, suite: string) => ({ suite }));
    mocks.modelJudgesOf.mockImplementation((meta: { suite: string }) =>
      meta.suite === "DeskSuite"
        ? [
            {
              meta: { name: "j" },
              cls: class J {
                readonly marker = true;
              },
            },
          ]
        : [],
    );
    mocks.buildOf.mockResolvedValue({ app: { close } });
    mocks.seedWorldOf.mockResolvedValue({ deps: { deps: true }, world: { world: true } });
    spent.mockReturnValue(0.12345);
    mocks.seedGeneratorOf.mockReturnValue({
      generate: "generate-fn",
      spentUsd: spent,
      model: "gen-model",
    });
    mocks.seedJudgeDrafts.mockResolvedValue({
      drafts: [draft("d1"), draft("d2", "mustFail")],
      refused: [],
    });
  });

  it("asks for the judge by name: none, or an empty one", async () => {
    for (const positionals of [["seed-judge"], ["seed-judge", ""]]) {
      const error = await refusal(evalSeedJudgeCommand(contextOf(positionals)));

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.missing-argument"]);
      expect(error?.message).toBe(
        "name the judge: agboss eval seed-judge <Judge> — see agboss help eval seed-judge",
      );
    }
    expect(mocks.loadCliApplication).not.toHaveBeenCalled();
  });

  it("refuses a name no model judge of the application's suites has, a code judge included", async () => {
    const error = await refusal(evalSeedJudgeCommand(contextOf(["seed-judge", "nobody\u001b"])));

    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe(
      'no model judge named "nobody\\u{1b}" in an eval suite of the application (a code judge has no fixtures to seed) — see agboss help eval seed-judge',
    );
    expect(mocks.buildOf).not.toHaveBeenCalled();
  });

  it("looks for the judge among the suites of the application, as the context loads them", async () => {
    await evalSeedJudgeCommand(contextOf(["seed-judge", "j"]));

    expect(mocks.loadEvalSuites).toHaveBeenCalledWith(application, { typescript: false });
    expect(mocks.checkEvalSuite.mock.calls.map((call) => call[1] as unknown)).toEqual([
      "OtherSuite",
      "DeskSuite",
    ]);
  });

  it("writes the drafts beside the suite, outside the judge's surface, and says how many, by whom, at what cost, and how to go on", async () => {
    const outcome = await evalSeedJudgeCommand(contextOf(["seed-judge", "j"]));

    expect(readFileSync(drafts, "utf8")).toBe(
      `${JSON.stringify(draft("d1"))}\n${JSON.stringify(draft("d2", "mustFail"))}\n`,
    );
    expect(said).toEqual([
      `2 draft fixtures of j written by gen-model → ${drafts} (spent $0.1235); 0 not taken`,
      "read them: agboss eval review --judge j --list; sign the right ones: agboss eval approve --judge j --fixture <ids> --key <path>",
    ]);
    expect(outcome).toEqual({
      result: {
        judge: "j",
        generator: "gen-model",
        drafts: [
          { id: "d1", kind: "mustPass" },
          { id: "d2", kind: "mustFail" },
        ],
        refused: [],
        spentUsd: 0.12345,
      },
      created: [drafts],
      warnings: [],
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("keeps the drafts already there and adds the new after them", async () => {
    writeFileSync(drafts, `${JSON.stringify(draft("old1"))}\n\n${JSON.stringify(draft("old2"))}\n`);

    await evalSeedJudgeCommand(contextOf(["seed-judge", "j"]));

    expect(readFileSync(drafts, "utf8")).toBe(
      [draft("old1"), draft("old2"), draft("d1"), draft("d2", "mustFail")]
        .map((one) => JSON.stringify(one))
        .join("\n") + "\n",
    );
  });

  it("names what the generator may not repeat: the ids of the fixtures and the drafts that exist, and the options it is given", async () => {
    writeFileSync(drafts, `${JSON.stringify(draft("old"))}\n`);
    writeFileSync(fixtures, `${JSON.stringify(draft("approved"))}\n`);

    await evalSeedJudgeCommand(
      contextOf(["seed-judge", "j"], {
        model: "m-1",
        provider: "p-1",
        bootstrap: true,
        "max-spend": "2.5",
      }),
    );

    expect(mocks.seedWorldOf).toHaveBeenCalledWith(
      expect.objectContaining({ app: { close } }),
      expect.anything(),
      { KEY: "v" },
    );
    expect(mocks.seedGeneratorOf).toHaveBeenCalledWith(
      { deps: true },
      { name: "j" },
      { model: "m-1", provider: "p-1" },
    );
    const given = mocks.seedJudgeDrafts.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(given).toMatchObject({
      world: { world: true },
      isBootstrap: true,
      generate: "generate-fn",
      spentUsd: spent,
      maxSpendUsd: 2.5,
    });
    expect([...(given.takenIds as Set<string>)].sort()).toEqual(["approved", "old"]);
  });

  it("is a full run by default: no bootstrap, no spend limit, the judge's own model", async () => {
    await evalSeedJudgeCommand(contextOf(["seed-judge", "j"]));

    expect(mocks.seedGeneratorOf).toHaveBeenCalledWith(
      { deps: true },
      { name: "j" },
      { model: undefined, provider: undefined },
    );
    expect(mocks.seedJudgeDrafts.mock.calls[0]?.[0]).toMatchObject({
      isBootstrap: false,
      maxSpendUsd: undefined,
    });
  });

  it("names each draft the generator made that was not taken, and what the run warns of", async () => {
    mocks.seedJudgeDrafts.mockResolvedValue({
      drafts: [draft("d1")],
      refused: [
        { kind: "mustFail", reason: "a duplicate id" },
        { kind: "adversarial", reason: "no output" },
      ],
    });
    mocks.seedGeneratorOf.mockReturnValue({
      generate: "g",
      spentUsd: spent,
      model: "gen-model",
      warning: "[judge.same-model-family] the generator is the judge's family",
    });

    const outcome = await evalSeedJudgeCommand(contextOf(["seed-judge", "j"]));

    expect(said).toEqual([
      `1 draft fixtures of j written by gen-model → ${drafts} (spent $0.1235); 2 not taken`,
      "not taken: mustFail — a duplicate id",
      "not taken: adversarial — no output",
      "read them: agboss eval review --judge j --list; sign the right ones: agboss eval approve --judge j --fixture <ids> --key <path>",
    ]);
    expect(outcome.warnings).toEqual([
      "[judge.same-model-family] the generator is the judge's family",
    ]);
    expect((outcome.result as { refused: unknown[] }).refused).toHaveLength(2);
  });

  it("writes no file, and creates none, where the generator made no draft", async () => {
    mocks.seedJudgeDrafts.mockResolvedValue({
      drafts: [],
      refused: [{ kind: "mustPass", reason: "bad" }],
    });

    const outcome = await evalSeedJudgeCommand(contextOf(["seed-judge", "j"]));

    expect(existsSync(drafts)).toBe(false);
    expect("created" in outcome).toBe(false);
    expect(said[0]).toContain("0 draft fixtures of j written");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("is refused where no workflow has a finish the judge judges: there is nothing to write fixtures of", async () => {
    mocks.seedWorldOf.mockResolvedValue(undefined);

    const error = await refusal(evalSeedJudgeCommand(contextOf(["seed-judge", "j"])));

    expect([error?.kind, error?.code]).toEqual(["language", "eval.judge-no-finish"]);
    expect(error?.message).toBe(
      "no workflow of the application has a finish whose output j judges: there is nothing to write fixtures of",
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.seedGeneratorOf).not.toHaveBeenCalled();
  });

  it("closes the built application when the drafts cannot be made", async () => {
    mocks.seedJudgeDrafts.mockRejectedValue(new Error("model down"));

    await expect(evalSeedJudgeCommand(contextOf(["seed-judge", "j"]))).rejects.toThrow(
      "model down",
    );

    expect(close).toHaveBeenCalledTimes(1);
    expect(existsSync(drafts)).toBe(false);
  });

  it("makes the drafts folder where the suite has none beside it", async () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-seed-judge-bare-"));
    mocks.loadEvalSuites.mockResolvedValue([
      { name: "desk", file: join(root, "desk.eval-suite.ts"), suite: "DeskSuite" },
    ]);

    await evalSeedJudgeCommand(contextOf(["seed-judge", "j"]));

    expect(existsSync(join(root, "judges", "j.fixture-drafts.jsonl"))).toBe(true);
  });
});
