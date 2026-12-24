/**
 * #871, #1467: a judge's fixtures on their way to a signature — what `eval review --judge --list` shows and what `eval approve
 * --judge --fixture` writes, shows, signs and puts back. The analysis and the signature are given, the files are real.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeKind, ItemState, judgeFixturesPartOf } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    analyse: vi.fn(),
    requireHuman: vi.fn(),
    requireRegistry: vi.fn(),
    signAndAppend: vi.fn(),
    filesOf: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/eval/approve-analysis.js", () => ({
  analyse: lazy("analyse"),
  requireHuman: lazy("requireHuman"),
  requireRegistry: lazy("requireRegistry"),
  signAndAppend: lazy("signAndAppend"),
}));
vi.mock("../../src/eval/judge-fixtures-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/eval/judge-fixtures-files.js")>()),
  filesOf: lazy("filesOf"),
}));

const { approveJudgeFixturesCommand, reviewJudgeCommand } =
  await import("../../src/eval/judge-fixtures-cli.js");

const said: string[] = [];
const contextOf = (values: OptionValues): CommandContext =>
  asFixture<CommandContext>({
    command: "eval",
    values,
    positionals: [],
    io: { cwd: "/", env: {} },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  });
const fixtureLine = (id: string, kind = "mustPass", note?: string): string =>
  JSON.stringify({
    id,
    kind,
    finish: "reply",
    output: { text: id },
    task: `task of ${id}`,
    ...(note === undefined ? {} : { note }),
  });
const linesText = (...lines: string[]): string =>
  lines.length === 0 ? "" : `${lines.join("\n")}\n`;

const dir = () => mkdtempSync(join(tmpdir(), "agboss-judge-fixtures-"));
const filesIn = (root: string) => {
  const folder = join(root, "judges");
  mkdirSync(folder, { recursive: true });
  return {
    fixtures: join(folder, "j.fixtures.jsonl"),
    drafts: join(folder, "j.fixture-drafts.jsonl"),
  };
};

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("eval review --judge --list", () => {
  it("is refused without --list, naming the way to ask", async () => {
    const error = await reviewJudgeCommand(contextOf({ judge: "j" })).then(
      () => undefined,
      (caught: unknown) => caught as CliError,
    );

    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe(
      "--judge needs --list: agboss eval review --judge <J> --list — see agboss help eval review",
    );
    expect(mocks.filesOf).not.toHaveBeenCalled();
  });

  it("shows the approved fixtures by kind and each draft waiting, with its note, as the person reads them", async () => {
    const files = filesIn(dir());
    mocks.filesOf.mockResolvedValue(files);
    writeFileSync(files.fixtures, linesText(fixtureLine("a1"), fixtureLine("a2", "mustFail")));
    writeFileSync(
      files.drafts,
      linesText(
        fixtureLine("d1", "adversarial", "a note"),
        fixtureLine("d2", "mustPass"),
        fixtureLine("d3", "mustFail", "esc\u001b[2J"),
      ),
    );

    const outcome = await reviewJudgeCommand(contextOf({ judge: "j", list: true }));

    expect(said).toEqual([
      `j: {"mustPass":1,"mustFail":1,"adversarial":0} in ${files.fixtures}`,
      `3 drafts waiting in ${files.drafts}:`,
      "  d1  adversarial  — a note",
      "  d2  mustPass",
      "  d3  mustFail  — esc\\u{1b}[2J",
    ]);
    expect(outcome).toEqual({
      result: {
        judge: "j",
        approved: { mustPass: 1, mustFail: 1, adversarial: 0 },
        drafts: [
          { id: "d1", kind: "adversarial", note: "a note" },
          { id: "d2", kind: "mustPass", note: null },
          { id: "d3", kind: "mustFail", note: "esc\u001b[2J" },
        ],
      },
    });
    expect(mocks.filesOf).toHaveBeenCalledWith(expect.anything(), "j");
  });

  it("shows no approved fixture and no draft of a judge that has none, and names the judge as it was asked", async () => {
    const files = filesIn(dir());
    mocks.filesOf.mockResolvedValue(files);

    const outcome = await reviewJudgeCommand(contextOf({ judge: "j\u001b", list: true }));

    expect(said).toEqual([
      `j\\u{1b}: {"mustPass":0,"mustFail":0,"adversarial":0} in ${files.fixtures}`,
      `0 drafts waiting in ${files.drafts}:`,
    ]);
    expect(outcome.result).toEqual({
      judge: "j\u001b",
      approved: { mustPass: 0, mustFail: 0, adversarial: 0 },
      drafts: [],
    });
  });

  it("reads --judge as no name at all where none was given: the files of the judge nobody named", async () => {
    mocks.filesOf.mockResolvedValue(filesIn(dir()));

    const outcome = await reviewJudgeCommand(contextOf({ list: true }));

    expect(mocks.filesOf).toHaveBeenCalledWith(expect.anything(), "");
    expect((outcome.result as { judge: string }).judge).toBe("");
  });

  it("is refused where a fixtures file is no fixtures file, naming the line", async () => {
    const files = filesIn(dir());
    mocks.filesOf.mockResolvedValue(files);
    writeFileSync(files.fixtures, "{ not json\n");

    await expect(reviewJudgeCommand(contextOf({ judge: "j", list: true }))).rejects.toMatchObject({
      code: "eval.judge-fixtures-invalid",
    });
  });
});

describe("eval approve --judge --fixture", () => {
  const registry = { registry: true };
  const KEPT = fixtureLine("kept1");

  /** The analysis of the project: the judge's status and surface (its parts, with the fixtures part of the file as it is). */
  const analysisOf = (parts: {
    state?: ItemState | undefined;
    fixtures: string;
    prompt?: string;
    model?: string;
    surface?: boolean;
    status?: boolean;
    others?: boolean;
  }) =>
    asFixture({
      trust: { paths: { ledger: "/p/eval/approvals.jsonl" } },
      sourceProblems: [],
      statuses:
        parts.status === false
          ? []
          : [
              ...(parts.others === true
                ? [{ itemId: "judge:other", state: ItemState.Stale, heads: [] }]
                : []),
              { itemId: "judge:j", state: parts.state, heads: [{ entry: { recordId: "r0" } }] },
            ],
      surfaces: new Map(
        parts.surface === false
          ? []
          : [
              [
                "judge:j",
                {
                  itemId: "judge:j",
                  kind: "judge",
                  hash: "surface-hash",
                  sourceDigest: "source-digest",
                  parts: {
                    fixtures: parts.fixtures,
                    prompt: parts.prompt ?? "p1",
                    ...(parts.model === undefined ? {} : { model: parts.model }),
                  },
                },
              ],
            ],
      ),
    });

  /** A project where the judge is approved over its kept fixtures; the drafts file holds `drafts`. */
  const setup = (drafts: string[], kept: string[] = [KEPT]) => {
    const files = filesIn(dir());
    mocks.filesOf.mockResolvedValue(files);
    if (kept.length > 0) writeFileSync(files.fixtures, linesText(...kept));
    writeFileSync(files.drafts, linesText(...drafts));
    const keptText = kept.length > 0 ? linesText(...kept) : "";
    mocks.requireRegistry.mockReturnValue(registry);
    mocks.signAndAppend.mockReturnValue("batch-1");
    const written = (ids: string[]) =>
      linesText(
        ...kept,
        ...drafts.filter((line) => ids.some((id) => line.includes(`"id":"${id}"`))),
      );
    return { files, keptText, written };
  };
  const first = (keptText: string) =>
    analysisOf({ state: ItemState.Approved, fixtures: judgeFixturesPartOf(keptText) });
  const run = (values: OptionValues = {}) =>
    approveJudgeFixturesCommand(contextOf({ judge: "j", fixture: "d1,d2", key: "/k", ...values }));

  it("is refused without the fixtures to approve, before anything is read", async () => {
    const error = await approveJudgeFixturesCommand(contextOf({ judge: "j" })).then(
      () => undefined,
      (caught: unknown) => caught as CliError,
    );

    expect([error?.kind, error?.code]).toEqual(["usage", "usage.missing-argument"]);
    expect(error?.message).toBe(
      "--judge needs --fixture <id,…>: the drafts to approve — see agboss help eval approve",
    );
    expect(mocks.filesOf).not.toHaveBeenCalled();
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("moves the chosen drafts into the fixtures, shows each in full, signs the judge as a calibration and says what it did", async () => {
    const { files, keptText, written } = setup([
      fixtureLine("d1"),
      fixtureLine("d2"),
      fixtureLine("d3"),
    ]);
    const text = written(["d1", "d2"]);
    mocks.analyse
      .mockResolvedValueOnce(first(keptText))
      .mockResolvedValueOnce(
        analysisOf({ state: ItemState.Approved, fixtures: judgeFixturesPartOf(text) }),
      );

    const outcome = await run();

    expect(readFileSync(files.fixtures, "utf8")).toBe(text);
    expect(readFileSync(files.drafts, "utf8")).toBe(linesText(fixtureLine("d3")));
    expect(said[0]).toBe("2 drafts of j to approve, shown in full:");
    expect(said.filter((line) => line.startsWith("  fixture "))).toHaveLength(2);
    expect(said).toContain("    task: task of d1");
    expect(said.at(-1)).toBe("approved 2 fixtures of j, batch batch-1 → /p/eval/approvals.jsonl");
    expect(outcome).toEqual({
      result: { judge: "j", approved: ["d1", "d2"], batchId: "batch-1" },
      modified: ["/p/eval/approvals.jsonl", files.fixtures, files.drafts],
    });
    expect(mocks.signAndAppend).toHaveBeenCalledTimes(1);
    const [context, found, usedRegistry, items, command] = mocks.signAndAppend.mock
      .calls[0] as unknown[];
    expect(context).toBeDefined();
    expect(found).toBeDefined();
    expect(usedRegistry).toBe(registry);
    expect(command).toBe("eval approve");
    expect(items).toEqual([
      {
        itemId: "judge:j",
        itemKind: "judge",
        surfaceHash: "surface-hash",
        sourceDigest: "source-digest",
        parts: { fixtures: judgeFixturesPartOf(text), prompt: "p1" },
        previous: [{ entry: { recordId: "r0" } }],
        changeKind: ChangeKind.Calibration,
        reason: "fixtures approved: d1, d2",
      },
    ]);
  });

  it("asks the registry of the project, and a person's touch, naming the command to run again", async () => {
    const { keptText } = setup([fixtureLine("d1")]);
    const analysed = first(keptText);
    mocks.analyse.mockResolvedValue(analysed);
    mocks.analyse.mockResolvedValueOnce(analysed);

    await run({ fixture: "d1" }).catch(() => undefined);

    expect(mocks.requireRegistry).toHaveBeenCalledWith(
      (analysed as { trust: unknown }).trust,
      "eval approve",
    );
    expect(mocks.requireHuman).toHaveBeenCalledWith(
      expect.anything(),
      (analysed as { trust: unknown }).trust,
      "eval approve",
      "agboss eval approve --judge j --fixture d1 --key <your hardware key>",
    );
  });

  it("starts the fixtures file where the judge had none, and creates its folder", async () => {
    const root = dir();
    const files = {
      fixtures: join(root, "new", "judges", "j.fixtures.jsonl"),
      drafts: join(root, "j.fixture-drafts.jsonl"),
    };
    mocks.filesOf.mockResolvedValue(files);
    writeFileSync(files.drafts, linesText(fixtureLine("d1")));
    mocks.requireRegistry.mockReturnValue(registry);
    mocks.signAndAppend.mockReturnValue("batch-1");
    const text = linesText(fixtureLine("d1"));
    mocks.analyse
      .mockResolvedValueOnce(
        analysisOf({ state: ItemState.Approved, fixtures: judgeFixturesPartOf("") }),
      )
      .mockResolvedValueOnce(
        analysisOf({ state: ItemState.Approved, fixtures: judgeFixturesPartOf(text) }),
      );

    await run({ fixture: "d1" });

    expect(readFileSync(files.fixtures, "utf8")).toBe(text);
    expect(readFileSync(files.drafts, "utf8")).toBe("");
  });

  it("is refused for a judge that is not approved as it is: what it is, or that nothing is known of it", async () => {
    setup([fixtureLine("d1")]);

    for (const [state, named] of [
      [ItemState.Stale, "stale"],
      [ItemState.Draft, "draft"],
      [undefined, "unknown"],
    ] as const) {
      mocks.analyse.mockResolvedValueOnce(analysisOf({ state, fixtures: "x" }));

      const error = await run({ fixture: "d1" }).then(
        () => undefined,
        (caught: unknown) => caught as CliError,
      );

      expect([error?.kind, error?.code], named).toEqual(["usage", "usage.option-value"]);
      expect(error?.message).toBe(
        `judge j is ${named}, not approved: its prompt, model, code or settings changed (or it was never signed) — agboss eval review shows what waits; sign the judge with agboss eval approve --item judge:j before approving fixtures, so a fixtures approval signs nothing else — see agboss help eval approve`,
      );
    }
    mocks.analyse.mockResolvedValueOnce(analysisOf({ fixtures: "x", status: false }));
    await expect(run({ fixture: "d1" })).rejects.toThrow(/judge j is unknown, not approved/u);
  });

  it("is refused where the fixtures it keeps are not the ones the judge's signature covers: nothing is written", async () => {
    const { files, keptText } = setup([fixtureLine("d1")]);
    mocks.analyse.mockResolvedValueOnce(
      analysisOf({
        state: ItemState.Approved,
        fixtures: judgeFixturesPartOf(`${keptText}${fixtureLine("other")}\n`),
      }),
    );

    const error = await run({ fixture: "d1" }).then(
      () => undefined,
      (caught: unknown) => caught as CliError,
    );

    expect([error?.kind, error?.code]).toEqual(["conflict", "eval.fixtures-changed-after-review"]);
    expect(error?.message).toBe(
      "the approved fixtures of judge j are not the ones its signature covers — the file was edited after it was signed: nothing was written or signed",
    );
    expect(readFileSync(files.fixtures, "utf8")).toBe(keptText);
    expect(readFileSync(files.drafts, "utf8")).toBe(linesText(fixtureLine("d1")));
    expect(mocks.signAndAppend).not.toHaveBeenCalled();
  });

  describe("when the signing cannot go on", () => {
    const failWith = async (
      second: unknown,
      expectation: (error: CliError | undefined) => void,
    ) => {
      const { files, keptText } = setup([fixtureLine("d1"), fixtureLine("d2")]);
      mocks.analyse.mockResolvedValueOnce(first(keptText)).mockResolvedValueOnce(second);

      const error = await run().then(
        () => undefined,
        (caught: unknown) => caught as CliError,
      );

      expectation(error);
      expect(readFileSync(files.fixtures, "utf8")).toBe(keptText);
      expect(readFileSync(files.drafts, "utf8")).toBe(
        linesText(fixtureLine("d1"), fixtureLine("d2")),
      );
      expect(mocks.signAndAppend).not.toHaveBeenCalled();
    };

    it("puts both files back where the fixtures are not what was shown: the file changed while the approval was prepared", async () => {
      await failWith(
        analysisOf({ state: ItemState.Approved, fixtures: "something else" }),
        (error) => {
          expect([error?.kind, error?.code]).toEqual([
            "conflict",
            "eval.fixtures-changed-after-review",
          ]);
          expect(error?.message).toBe(
            "the fixtures of judge j are not what was shown for approval: the file changed while the approval was prepared — nothing was signed",
          );
        },
      );
    });

    it("puts both files back where the judge changed in more than its fixtures, naming the parts", async () => {
      const { keptText } = setup([fixtureLine("d1"), fixtureLine("d2")]);
      const text = linesText(KEPT, fixtureLine("d1"), fixtureLine("d2"));
      const changed = analysisOf({
        state: ItemState.Approved,
        fixtures: judgeFixturesPartOf(text),
        prompt: "p2",
      });
      mocks.analyse.mockReset();
      mocks.analyse.mockResolvedValueOnce(first(keptText)).mockResolvedValueOnce(changed);

      const error = await run().then(
        () => undefined,
        (caught: unknown) => caught as CliError,
      );

      expect([error?.kind, error?.code]).toEqual(["conflict", "eval.surface-changed"]);
      expect(error?.message).toBe(
        "judge j changed in more than its fixtures while they were approved (prompt) — nothing was signed",
      );
    });

    it("puts both files back where the project has no surface or no status for the judge", async () => {
      for (const parts of [{ surface: false }, { status: false }]) {
        await failWith(
          analysisOf({ state: ItemState.Approved, fixtures: "x", ...parts }),
          (error) => {
            expect([error?.kind, error?.code]).toEqual(["language", "eval.surface-uncanonical"]);
            expect(error?.message).toBe("no surface for judge j");
          },
        );
      }
    });

    it("puts both files back where the signature cannot be made, the error as it was", async () => {
      const { files, keptText } = setup([fixtureLine("d1"), fixtureLine("d2")]);
      const text = linesText(KEPT, fixtureLine("d1"), fixtureLine("d2"));
      mocks.analyse
        .mockResolvedValueOnce(first(keptText))
        .mockResolvedValueOnce(
          analysisOf({ state: ItemState.Approved, fixtures: judgeFixturesPartOf(text) }),
        );
      mocks.signAndAppend.mockImplementation(() => {
        throw new CliError("usage", "eval.key-refused", "no key");
      });

      await expect(run()).rejects.toMatchObject({ code: "eval.key-refused" });

      expect(readFileSync(files.fixtures, "utf8")).toBe(keptText);
      expect(readFileSync(files.drafts, "utf8")).toBe(
        linesText(fixtureLine("d1"), fixtureLine("d2")),
      );
    });

    it("leaves no fixtures file where there was none before the signature failed", async () => {
      const root = dir();
      const files = {
        fixtures: join(root, "judges", "j.fixtures.jsonl"),
        drafts: join(root, "j.fixture-drafts.jsonl"),
      };
      mocks.filesOf.mockResolvedValue(files);
      writeFileSync(files.drafts, linesText(fixtureLine("d1")));
      mocks.requireRegistry.mockReturnValue(registry);
      mocks.analyse
        .mockResolvedValueOnce(
          analysisOf({ state: ItemState.Approved, fixtures: judgeFixturesPartOf("") }),
        )
        .mockResolvedValueOnce(
          analysisOf({
            state: ItemState.Approved,
            fixtures: judgeFixturesPartOf(linesText(fixtureLine("d1"))),
          }),
        );
      mocks.signAndAppend.mockImplementation(() => {
        throw new Error("signing failed");
      });

      await expect(run({ fixture: "d1" })).rejects.toThrow("signing failed");

      expect(existsSync(files.fixtures)).toBe(false);
      expect(readFileSync(files.drafts, "utf8")).toBe(linesText(fixtureLine("d1")));
    });
  });

  it("finds the judge among the statuses of other items: the first status is not the judge's", async () => {
    const { keptText, written } = setup([fixtureLine("d1")]);
    const text = written(["d1"]);
    mocks.analyse
      .mockResolvedValueOnce(
        analysisOf({
          state: ItemState.Approved,
          fixtures: judgeFixturesPartOf(keptText),
          others: true,
        }),
      )
      .mockResolvedValueOnce(
        analysisOf({
          state: ItemState.Approved,
          fixtures: judgeFixturesPartOf(text),
          others: true,
        }),
      );

    await run({ fixture: "d1" });

    expect(mocks.signAndAppend).toHaveBeenCalledTimes(1);
    expect(
      (mocks.signAndAppend.mock.calls[0]?.[3] as { previous: unknown }[])[0]?.previous,
    ).toEqual([{ entry: { recordId: "r0" } }]);
  });

  it("names every part that changed besides the fixtures, in the order they are, in the refusal", async () => {
    const { keptText } = setup([fixtureLine("d1")]);
    const text = linesText(KEPT, fixtureLine("d1"));
    mocks.analyse.mockResolvedValueOnce(
      analysisOf({ state: ItemState.Approved, fixtures: judgeFixturesPartOf(keptText) }),
    );
    mocks.analyse.mockResolvedValueOnce(
      analysisOf({
        state: ItemState.Approved,
        fixtures: judgeFixturesPartOf(text),
        prompt: "p2",
        model: "m2",
      }),
    );

    const error = await run({ fixture: "d1" }).then(
      () => undefined,
      (caught: unknown) => caught as CliError,
    );

    expect(error?.message).toBe(
      "judge j changed in more than its fixtures while they were approved (prompt, model) — nothing was signed",
    );
  });

  it("reads a judge the project has no surface for as one with no parts: whatever it has then besides its fixtures is a change", async () => {
    const { files, keptText } = setup([fixtureLine("d1")], []);
    mocks.analyse
      .mockResolvedValueOnce(
        analysisOf({ state: ItemState.Approved, fixtures: "x", surface: false }),
      )
      .mockResolvedValueOnce(
        analysisOf({
          state: ItemState.Approved,
          fixtures: judgeFixturesPartOf(linesText(fixtureLine("d1"))),
        }),
      );

    await expect(run({ fixture: "d1" })).rejects.toMatchObject({
      code: "eval.surface-changed",
      message: expect.stringContaining("(prompt)") as string,
    });

    expect(existsSync(files.fixtures)).toBe(false);
    expect(keptText).toBe("");
  });

  it("asks for the judge by the name it has, or by none at all where none was given", async () => {
    setup([fixtureLine("d1")]);
    mocks.analyse.mockResolvedValue(analysisOf({ state: ItemState.Stale, fixtures: "x" }));

    await approveJudgeFixturesCommand(contextOf({ fixture: "d1", key: "/k" })).catch(
      () => undefined,
    );

    expect(mocks.filesOf).toHaveBeenCalledWith(expect.anything(), "");
    expect(mocks.requireHuman.mock.calls[0]?.[3]).toBe(
      "agboss eval approve --judge '' --fixture d1 --key <your hardware key>",
    );
  });

  it("tells a person every fixture to approve, comma between them, in the command to run again", async () => {
    setup([fixtureLine("d1"), fixtureLine("d2")]);
    mocks.analyse.mockResolvedValue(analysisOf({ state: ItemState.Stale, fixtures: "x" }));

    await run().catch(() => undefined);

    expect(mocks.requireHuman.mock.calls[0]?.[3]).toBe(
      "agboss eval approve --judge j --fixture d1,d2 --key <your hardware key>",
    );
  });

  it("puts the files back without a second failure where the signature's failure took the fixtures file away", async () => {
    const root = dir();
    const files = {
      fixtures: join(root, "judges", "j.fixtures.jsonl"),
      drafts: join(root, "j.fixture-drafts.jsonl"),
    };
    mocks.filesOf.mockResolvedValue(files);
    writeFileSync(files.drafts, linesText(fixtureLine("d1")));
    mocks.requireRegistry.mockReturnValue(registry);
    mocks.analyse
      .mockResolvedValueOnce(
        analysisOf({ state: ItemState.Approved, fixtures: judgeFixturesPartOf("") }),
      )
      .mockResolvedValueOnce(
        analysisOf({
          state: ItemState.Approved,
          fixtures: judgeFixturesPartOf(linesText(fixtureLine("d1"))),
        }),
      );
    mocks.signAndAppend.mockImplementation(() => {
      rmSync(files.fixtures);
      throw new CliError("usage", "eval.key-refused", "no key");
    });

    await expect(run({ fixture: "d1" })).rejects.toMatchObject({ code: "eval.key-refused" });

    expect(existsSync(files.fixtures)).toBe(false);
  });

  it("is refused where a draft changes between what was shown and what is signed: nothing is signed", async () => {
    const { files, keptText } = setup([fixtureLine("d1")]);
    mocks.analyse.mockResolvedValueOnce(first(keptText));
    let reads = 0;
    mocks.requireRegistry.mockImplementation(() => {
      reads += 1;
      return registry;
    });
    // the drafts file changes after it was shown: the command reads it again after the display
    const original = said.push.bind(said);
    said.push = (...lines: string[]) => {
      if (lines[0]?.startsWith("    note:"))
        writeFileSync(files.drafts, linesText(fixtureLine("d1", "mustFail")));
      return original(...lines);
    };

    const error = await run({ fixture: "d1" }).then(
      () => undefined,
      (caught: unknown) => caught as CliError,
    );

    expect(reads).toBe(1);
    expect([error?.kind, error?.code]).toEqual(["conflict", "eval.fixtures-changed-after-review"]);
    expect(error?.message).toBe(
      "the drafts of judge j changed after they were shown — nothing was signed; run the command again to read them",
    );
    expect(readFileSync(files.fixtures, "utf8")).toBe(keptText);
    expect(mocks.signAndAppend).not.toHaveBeenCalled();
  });
});
