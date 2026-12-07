/**
 * #870 AC1, decision 107: `eval variants` CLI command — drafts written to `<suite>.eval-drafts.json`
 * beside the suite (never mutating `.eval-suite.ts`), merging existing drafts, case filtering, budget
 * caps (`--max-spend`, `--max-tokens`), and every refusal path.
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
    variantsWorldOf: vi.fn(),
    variantGeneratorOf: vi.fn(),
    variantCasesOf: vi.fn(),
    generateVariantDrafts: vi.fn(),
    parseDraftsFile: vi.fn(),
    mergeVariantDrafts: vi.fn(),
    loadCliApplication: vi.fn(),
    buildOf: vi.fn(),
    suiteOf: vi.fn(),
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
  variantsWorldOf: lazy("variantsWorldOf"),
  variantGeneratorOf: lazy("variantGeneratorOf"),
  variantCasesOf: lazy("variantCasesOf"),
  generateVariantDrafts: lazy("generateVariantDrafts"),
  parseDraftsFile: lazy("parseDraftsFile"),
  mergeVariantDrafts: lazy("mergeVariantDrafts"),
}));
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: lazy("loadCliApplication"),
}));
vi.mock("../../src/eval/run-shared.js", () => ({ buildOf: lazy("buildOf") }));
vi.mock("../../src/eval/run-options.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/eval/run-options.js")>()),
  suiteOf: lazy("suiteOf"),
}));

const { evalVariantsCommand } = await import("../../src/eval/variants-cli.js");

const said: string[] = [];
const contextOf = (values: OptionValues = {}, cwd = "/"): CommandContext =>
  asFixture<CommandContext>({
    command: "eval",
    values,
    positionals: ["variants"],
    io: { cwd, env: {}, registerTypeScript: false },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  });

const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );

const variantDraft = (name: string, baseCase = "c1") => ({
  name,
  source: "variant",
  baseCase,
  input: { text: name },
  relation: { kind: "same-decision" },
  needs: [],
});

describe("eval variants", () => {
  const close = vi.fn();
  const application = { name: "App" };
  let root: string;
  let suiteFile: string;
  let draftsFile: string;
  const spentUsd = vi.fn();
  const spentTokens = vi.fn();

  beforeEach(() => {
    said.length = 0;
    for (const mock of [...Object.values(mocks), close, spentUsd, spentTokens]) mock.mockReset();
    root = mkdtempSync(join(tmpdir(), "agboss-eval-variants-"));
    mkdirSync(join(root, "eval-suites"), { recursive: true });
    suiteFile = join(root, "eval-suites", "desk.eval-suite.ts");
    draftsFile = join(root, "eval-suites", "desk-eval-suite.eval-drafts.json");
    writeFileSync(suiteFile, "// untouched suite source\n");
    const found = { name: "desk-eval-suite", file: suiteFile, suite: "DeskSuite" };
    mocks.loadCliApplication.mockResolvedValue({ application });
    mocks.loadEvalSuites.mockResolvedValue([found]);
    mocks.suiteOf.mockReturnValue(found);
    mocks.checkEvalSuite.mockReturnValue({ name: "desk-eval-suite", cases: [{ name: "c1" }] });
    mocks.buildOf.mockResolvedValue({ app: { close } });
    mocks.variantsWorldOf.mockReturnValue({
      deps: { deps: true },
      world: { suite: "desk-eval-suite", target: "start-1" },
    });
    spentUsd.mockReturnValue(0.05);
    spentTokens.mockReturnValue(320);
    mocks.variantGeneratorOf.mockReturnValue({
      model: "gen-model",
      generate: "gen-fn",
      spentUsd,
      spentTokens,
    });
    mocks.variantCasesOf.mockReturnValue([
      { name: "c1", input: { text: "one" } },
      { name: "c2", input: { text: "two" } },
    ]);
    mocks.generateVariantDrafts.mockResolvedValue({
      drafts: [variantDraft("c1-variant-1", "c1")],
      refused: [],
    });
    mocks.parseDraftsFile.mockReturnValue({
      kind: "read",
      file: {
        kind: "agboss.eval-drafts",
        schemaVersion: 1,
        suite: "desk-eval-suite",
        target: "start-1",
        drafts: [variantDraft("old-1", "c1")],
        unresolved: [],
      },
    });
    mocks.mergeVariantDrafts.mockImplementation(
      (
        existing: { drafts?: unknown[]; unresolved?: unknown[] } | undefined,
        meta: { suite: string; target: string },
        added: unknown[],
      ) => ({
        kind: "agboss.eval-drafts",
        schemaVersion: 1,
        suite: meta.suite,
        target: meta.target,
        drafts: [...(existing?.drafts ?? []), ...added],
        unresolved: existing?.unresolved ?? [],
      }),
    );
  });

  it("validates --count, --max-spend and --max-tokens before loading the application", async () => {
    for (const bad of ["0", "-2", "1.5", "abc"]) {
      const error = await refusal(evalVariantsCommand(contextOf({ count: bad })));
      expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
      expect(error?.message).toBe(
        `option --count needs a whole number from 1, got "${bad}" — see agboss help eval variants`,
      );
    }
    const badSpend = await refusal(evalVariantsCommand(contextOf({ "max-spend": "-1" })));
    expect([badSpend?.kind, badSpend?.code]).toEqual(["usage", "usage.option-value"]);
    const badTokens = await refusal(evalVariantsCommand(contextOf({ "max-tokens": "1.5" })));
    expect([badTokens?.kind, badTokens?.code]).toEqual(["usage", "usage.option-value"]);
    expect(mocks.loadCliApplication).not.toHaveBeenCalled();
  });

  it("writes variant drafts to <suite>.eval-drafts.json without touching the suite file and reports spend & tokens", async () => {
    const outcome = await evalVariantsCommand(contextOf({}, root));

    expect(readFileSync(suiteFile, "utf8")).toBe("// untouched suite source\n");
    const written = JSON.parse(readFileSync(draftsFile, "utf8")) as {
      suite: string;
      drafts: unknown[];
    };
    expect(written.suite).toBe("desk-eval-suite");
    expect(written.drafts).toEqual([variantDraft("c1-variant-1", "c1")]);
    expect(mocks.loadEvalSuites).toHaveBeenCalledWith(application, { typescript: false });
    expect(mocks.generateVariantDrafts).toHaveBeenCalledWith(
      expect.objectContaining({
        count: 3,
        maxSpendUsd: undefined,
        maxTokens: undefined,
      }),
    );
    const firstCall = mocks.generateVariantDrafts.mock.calls[0]?.[0] as {
      takenNames: Set<string>;
    };
    expect([...firstCall.takenNames]).toEqual([]);
    expect("budgetExceeded" in (outcome.result as object)).toBe(false);
    expect(said).toEqual([
      `1 variant drafts of desk-eval-suite written by gen-model → ${draftsFile} (spent $0.0500, 320 tokens); 0 not taken`,
      "review them: agboss eval review --suite desk-eval-suite --list; drafts gate nothing until copied into the suite and signed with agboss eval approve",
    ]);
    expect(outcome).toEqual({
      result: {
        suite: "desk-eval-suite",
        generator: "gen-model",
        drafts: [
          {
            name: "c1-variant-1",
            baseCase: "c1",
            relation: { kind: "same-decision" },
          },
        ],
        refused: [],
        spentUsd: 0.05,
        spentTokens: 320,
      },
      created: [draftsFile],
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("filters cases by repeatable/comma-separated --case (deduplicated) and refuses unknown case names", async () => {
    await evalVariantsCommand(
      contextOf(
        {
          case: ["c2,c2", "c2"],
          count: "1",
          model: "anthropic/claude-sonnet-5",
          provider: "anthropic",
          "max-spend": "1.25",
          "max-tokens": "5000",
        },
        root,
      ),
    );

    expect(mocks.variantGeneratorOf).toHaveBeenCalledWith(
      { deps: true },
      { name: "desk-eval-suite", cases: [{ name: "c1" }] },
      { model: "anthropic/claude-sonnet-5", provider: "anthropic" },
    );
    expect(mocks.generateVariantDrafts).toHaveBeenCalledWith(
      expect.objectContaining({
        cases: [{ name: "c2", input: { text: "two" } }],
        count: 1,
        maxSpendUsd: 1.25,
        maxTokens: 5000,
      }),
    );

    const unknown = await refusal(
      evalVariantsCommand(contextOf({ case: "c1,missing\u001b" }, root)),
    );
    expect([unknown?.kind, unknown?.code]).toEqual(["usage", "usage.option-value"]);
    expect(unknown?.message).toContain('no case named "missing\\u{1b}" in desk-eval-suite');
    expect(mocks.buildOf).toHaveBeenCalledTimes(1);
  });

  it("merges with an existing drafts file, passes takenNames, and refuses a corrupted drafts file", async () => {
    writeFileSync(draftsFile, '{"kind":"agboss.eval-drafts"}');

    await evalVariantsCommand(contextOf({}, root));

    expect(mocks.parseDraftsFile).toHaveBeenCalledWith(
      '{"kind":"agboss.eval-drafts"}',
      "desk-eval-suite",
    );
    const given = mocks.generateVariantDrafts.mock.calls[0]?.[0] as { takenNames: Set<string> };
    expect([...given.takenNames]).toEqual(["old-1"]);
    const written = JSON.parse(readFileSync(draftsFile, "utf8")) as { drafts: unknown[] };
    expect(written.drafts).toHaveLength(2);

    mocks.parseDraftsFile.mockReturnValue({ kind: "invalid", reason: "not JSON" });
    const bad = await refusal(evalVariantsCommand(contextOf({}, root)));
    expect([bad?.kind, bad?.code]).toEqual(["language", "eval.drafts-invalid"]);
    expect(bad?.message).toContain("not JSON");
  });

  it("supports --out, reports refused items and budgetExceeded, and writes no file when 0 drafts are made", async () => {
    const customOut = join(root, "custom", "out.json");
    mocks.generateVariantDrafts.mockResolvedValue({
      drafts: [variantDraft("c1-variant-1", "c1")],
      refused: [{ caseName: "c2", reason: "the spend limit was reached before this call" }],
      budgetExceeded: "spend",
    });

    const withOut = await evalVariantsCommand(contextOf({ out: customOut }, root));
    expect(existsSync(customOut)).toBe(true);
    expect(withOut.created).toEqual([customOut]);
    expect(withOut.result).toMatchObject({ budgetExceeded: "spend" });
    expect(said).toContain("not taken: c2 — the spend limit was reached before this call");
    expect(said).toContain("the spend limit was reached: remaining cases were skipped");

    said.length = 0;
    mocks.generateVariantDrafts.mockResolvedValue({
      drafts: [],
      refused: [{ caseName: "c1", reason: "bad" }],
    });
    const empty = await evalVariantsCommand(contextOf({}, root));
    expect(existsSync(draftsFile)).toBe(false);
    expect("created" in empty).toBe(false);
    expect(said[0]).toContain("0 variant drafts");
  });

  it("never prints a refusal reason or case name with a raw control or escape character", async () => {
    mocks.generateVariantDrafts.mockResolvedValue({
      drafts: [],
      refused: [{ caseName: "c\u001b[2Jx", reason: "bad \u001b]0;pwned\u0007 text\u0085" }],
    });
    await evalVariantsCommand(contextOf({}, root));
    const line = said.find((one) => one.startsWith("not taken:")) ?? "";
    expect(line).toBe("not taken: c\\u{1b}[2Jx — bad \\u{1b}]0;pwned\\u{7} text\\u{85}");
    const raw = [...said.join("")].filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f);
    });
    expect(raw).toEqual([]);
  });

  it("returns 0 drafts without calling the generator when the suite has no cases", async () => {
    mocks.variantCasesOf.mockReturnValue([]);

    const outcome = await evalVariantsCommand(contextOf({}, root));

    expect(mocks.buildOf).not.toHaveBeenCalled();
    expect(mocks.generateVariantDrafts).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      result: {
        suite: "desk-eval-suite",
        drafts: [],
        refused: [],
        spentUsd: 0,
        spentTokens: 0,
      },
    });
    expect(said).toEqual(["desk-eval-suite has no cases to vary"]);
  });

  it("refuses when the application has no models and always closes the built application on error", async () => {
    mocks.variantsWorldOf.mockReturnValue(undefined);
    const noWorld = await refusal(evalVariantsCommand(contextOf({}, root)));
    expect([noWorld?.kind, noWorld?.code]).toEqual(["language", "eval.variants-no-models"]);
    expect(noWorld?.message).toBe(
      "desk-eval-suite: the application has no models to generate variants with",
    );
    expect(close).toHaveBeenCalledTimes(1);

    mocks.variantsWorldOf.mockReturnValue({
      deps: { deps: true },
      world: { suite: "desk-eval-suite", target: "start-1" },
    });
    mocks.variantGeneratorOf.mockReturnValue(undefined);
    const noGen = await refusal(evalVariantsCommand(contextOf({}, root)));
    expect([noGen?.kind, noGen?.code]).toEqual(["language", "eval.variants-no-models"]);
    expect(noGen?.message).toBe(
      "desk-eval-suite: the application has no models to generate variants with",
    );
    expect(close).toHaveBeenCalledTimes(2);

    mocks.variantGeneratorOf.mockReturnValue({
      model: "gen-model",
      generate: "gen-fn",
      spentUsd,
      spentTokens,
    });
    mocks.generateVariantDrafts.mockRejectedValue(new Error("model down"));
    await expect(evalVariantsCommand(contextOf({}, root))).rejects.toThrow("model down");
    expect(close).toHaveBeenCalledTimes(3);
  });
});
