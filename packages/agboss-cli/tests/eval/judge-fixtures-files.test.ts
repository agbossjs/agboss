/**
 * #871, #1467: a judge's fixture files as `eval review --judge` and `eval approve --judge` read them — where they are, how a
 * file that is not one is refused, the drafts an approval names, and every field of a draft as the approver reads it.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JudgeFixtureKind, type JudgeFixture } from "@agboss/core/eval";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";

const mocks = vi.hoisted(() => ({
  loadCliApplication: vi.fn(),
  loadEvalSuites: vi.fn(),
  checkEvalSuite: vi.fn(),
  modelJudgesOf: vi.fn(),
}));
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: mocks.loadCliApplication,
}));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  loadEvalSuites: mocks.loadEvalSuites,
  checkEvalSuite: mocks.checkEvalSuite,
  modelJudgesOf: mocks.modelJudgesOf,
}));

const { KINDS, chosenOf, countsOf, describeDraft, digestOfLines, filesOf, readLines, textOfFile } =
  await import("../../src/eval/judge-fixtures-files.js");

const dir = mkdtempSync(join(tmpdir(), "agboss-judge-files-"));
const put = (name: string, text: string): string => {
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
};
const line = (id: string, kind = "mustPass", more: Record<string, unknown> = {}): string =>
  JSON.stringify({ id, kind, finish: "f", output: { a: 1 }, task: "t", ...more });

const caught = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("did not throw");
};

describe("the files of a judge", () => {
  const context = { io: {} } as CommandContext;
  beforeEach(() => {
    mocks.loadCliApplication.mockReset().mockResolvedValue({ application: "app" });
    mocks.checkEvalSuite.mockReset().mockImplementation((_app: unknown, suite: unknown) => suite);
    mocks.modelJudgesOf
      .mockReset()
      .mockImplementation((meta: { judges: string[] }) =>
        meta.judges.map((name) => ({ meta: { name } })),
      );
  });

  it("are beside the first suite that names the judge: judges/<judge>.fixtures.jsonl and .fixture-drafts.jsonl", async () => {
    mocks.loadEvalSuites.mockResolvedValue([
      { file: "/p/eval-suites/a.eval-suite.ts", suite: { judges: ["other"] } },
      { file: "/p/eval-suites/b.eval-suite.ts", suite: { judges: ["x", "quotes"] } },
      { file: "/q/other-suites/c.eval-suite.ts", suite: { judges: ["quotes"] } },
    ]);

    expect(await filesOf(context, "quotes")).toEqual({
      fixtures: "/p/eval-suites/judges/quotes.fixtures.jsonl",
      drafts: "/p/eval-suites/judges/quotes.fixture-drafts.jsonl",
    });
  });

  it("are a usage error naming the judge when no suite has it", async () => {
    mocks.loadEvalSuites.mockResolvedValue([
      { file: "/p/eval-suites/a.eval-suite.ts", suite: { judges: ["other"] } },
    ]);

    await expect(filesOf(context, "quotes")).rejects.toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        'no model judge named "quotes" in the project\'s suites — see agboss help eval review',
    });
  });
});

describe("textOfFile", () => {
  it("is the file's text, and the empty text for a file that is not there", () => {
    expect(textOfFile(put("t.jsonl", "héllo\n"))).toBe("héllo\n");
    expect(textOfFile(join(dir, "absent.jsonl"))).toBe("");
  });
});

describe("readLines", () => {
  it("pairs each fixture with the line it was read from, blank lines left out", () => {
    const first = line("one");
    const second = line("two", "mustFail");
    const file = put("r.jsonl", `${first}\n\n  \n${second}\n`);

    expect(readLines(file).map((one) => [one.fixture.id, one.line])).toEqual([
      ["one", first],
      ["two", second],
    ]);
  });

  it("is no lines for a file that is not there", () => {
    expect(readLines(join(dir, "none.jsonl"))).toEqual([]);
  });

  it("refuses a file that is not a fixtures file: a language error naming the file, the line and why", () => {
    const file = put("bad.jsonl", `${line("one")}\n{ nope\n`);

    const error = caught(() => readLines(file));

    expect(error).toMatchObject({
      kind: "language",
      code: "eval.judge-fixtures-invalid",
      message: `${file} is not a fixtures file: line 2: it is no JSON`,
    });
  });
});

describe("countsOf", () => {
  it("counts the fixtures of each kind, a kind with none as zero", () => {
    const fixtures = readLines(
      put("c.jsonl", [line("a"), line("b"), line("c", "adversarial")].join("\n")),
    ).map((one) => one.fixture);

    expect(KINDS).toEqual(["mustPass", "mustFail", "adversarial"]);
    expect(countsOf(fixtures)).toEqual({ mustPass: 2, mustFail: 0, adversarial: 1 });
    expect(countsOf([])).toEqual({ mustPass: 0, mustFail: 0, adversarial: 0 });
  });
});

describe("chosenOf", () => {
  const draftsOf = (...ids: string[]) =>
    readLines(put(`d-${ids.join("")}.jsonl`, ids.map((id) => line(id)).join("\n")));

  it("is the drafts the ids name, and the fixtures already approved", () => {
    const drafts = draftsOf("a", "b", "c");
    const files = { fixtures: put("kept.jsonl", line("k")), drafts: "unused" };

    const { chosen, kept } = chosenOf("quotes", ["c", "a"], files, drafts);

    expect(chosen.map((one) => one.fixture.id)).toEqual(["a", "c"]);
    expect(kept.map((one) => one.fixture.id)).toEqual(["k"]);
  });

  it("refuses an id no draft has, naming each", () => {
    const files = { fixtures: join(dir, "none.jsonl"), drafts: "unused" };

    expect(caught(() => chosenOf("quotes", ["a", "x", "y"], files, draftsOf("a")))).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message: "no draft with the id x, y for quotes — see agboss help eval approve",
    });
  });

  it("refuses a draft whose id is any of those already approved, not only the first", () => {
    const files = {
      fixtures: put("kept3.jsonl", [line("k1"), line("k2")].join("\n")),
      drafts: "unused",
    };

    expect(caught(() => chosenOf("quotes", ["k2"], files, draftsOf("k2", "b")))).toMatchObject({
      message: "a fixture k2 is already approved for quotes — see agboss help eval approve",
    });
    expect(chosenOf("quotes", ["b"], files, draftsOf("k2", "b")).kept).toHaveLength(2);
  });

  it("refuses a draft whose id is already approved", () => {
    const files = { fixtures: put("kept2.jsonl", line("a")), drafts: "unused" };

    expect(caught(() => chosenOf("quotes", ["a"], files, draftsOf("a", "b")))).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message: "a fixture a is already approved for quotes — see agboss help eval approve",
    });
  });

  it("takes no id as nothing chosen", () => {
    const files = { fixtures: join(dir, "none.jsonl"), drafts: "unused" };

    expect(chosenOf("quotes", [], files, draftsOf("a")).chosen).toEqual([]);
  });
});

describe("describeDraft", () => {
  const fixtureOf = (text: string): { fixture: JudgeFixture; line: string } => {
    const [one] = readLines(put("f.jsonl", text));
    if (one === undefined) throw new Error("no fixture");
    return one;
  };

  it("says every field, the ones a draft left out as what the signature covers", () => {
    const text = line("fx");
    const { fixture } = fixtureOf(text);

    expect(describeDraft(fixture, text)).toEqual([
      `  fixture fx  (sha256 ${digestOfLines([text]).slice(0, 16)})`,
      `    kind: ${JudgeFixtureKind.MustPass}`,
      "    finish: f",
      "    task: t",
      '    output: {"a":1}',
      "    toolCalls: []",
      "    retrievals: []",
      "    history: []",
      "    tenant: null",
      "    execution: null",
      "    note: ",
    ]);
  });

  it("says every field a draft has, escaped", () => {
    const text = line("fx", "adversarial", {
      toolCalls: [{ name: "t" }],
      retrievals: [],
      history: [{ start: "s", finish: "f" }],
      tenant: { id: "x" },
      execution: "run\u001b[2J",
      note: "why‮",
    });
    const { fixture } = fixtureOf(text);

    const lines = describeDraft(fixture, text);

    expect(lines.slice(5)).toEqual([
      '    toolCalls: [{"name":"t"}]',
      "    retrievals: []",
      '    history: [{"start":"s","finish":"f"}]',
      '    tenant: {"id":"x"}',
      "    execution: run\\u{1b}[2J",
      "    note: why\\u{202e}",
    ]);
  });

  it("digests the draft's line as the file keeps it: the digest of one line, not of none", () => {
    expect(digestOfLines(["a"])).not.toBe(digestOfLines([]));
    expect(digestOfLines(["a"])).toMatch(/^[0-9a-f]{64}$/u);
  });
});
