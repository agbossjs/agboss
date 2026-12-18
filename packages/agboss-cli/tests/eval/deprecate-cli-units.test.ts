/**
 * #870, #1449: `agboss eval deprecate` — the retirement of an item on purpose: what it asks for, which intent change a case or a
 * suite's policy is retired under, how an invariant is retired (never under one), and what is signed. The analysis, the intent rules
 * and the signature are given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeKind } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { intentRequiredMessage } from "../../src/eval/approve-intent.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    analyse: vi.fn(),
    requireRegistry: vi.fn(),
    requireHuman: vi.fn(),
    signAndAppend: vi.fn(),
    itemIdsOf: vi.fn(),
    approvedIntentOf: vi.fn(),
    requireCovered: vi.fn(),
    retirement: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("../../src/eval/approve-analysis.js", () => ({
  analyse: lazy("analyse"),
  requireRegistry: lazy("requireRegistry"),
  requireHuman: lazy("requireHuman"),
  signAndAppend: lazy("signAndAppend"),
}));
vi.mock("../../src/eval/item-flags.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/eval/item-flags.js")>()),
  itemIdsOf: lazy("itemIdsOf"),
}));
vi.mock("../../src/eval/approve-intent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/eval/approve-intent.js")>()),
  approvedIntentOf: lazy("approvedIntentOf"),
  requireCovered: lazy("requireCovered"),
}));
vi.mock("../../src/eval/approve-items.js", () => ({ retirement: lazy("retirement") }));

const { evalDeprecateCommand } = await import("../../src/eval/deprecate-cli.js");

const said: string[] = [];
const contextOf = (positionals: string[], values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval deprecate",
    values,
    positionals,
    io: { cwd: "/p", env: {} },
    say: (line: string) => said.push(line),
  });
const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );
const record = (
  itemId: string,
  parts: {
    changeKind?: ChangeKind;
    previous?: string[];
    cohorts?: string[];
    isInvariant?: boolean;
  } = {},
) => ({
  entry: {
    recordId: `r-${itemId}-${parts.changeKind ?? "x"}`,
    itemId,
    previousRecordIds: parts.previous ?? [],
    changeKind: ChangeKind.Calibration,
    ...parts,
  },
});
const LEDGER = "/p/eval/approvals.jsonl";

describe("eval deprecate", () => {
  const registry = { registry: true };
  const surfaces = new Map([["case:s/a", { itemId: "case:s/a" }]]);
  const analysisOf = (
    records: ReturnType<typeof record>[] = [],
    cohorts: Record<string, string[]> = {},
    statuses: unknown[] = [],
  ) =>
    asFixture({
      surfaces,
      cohorts: new Map(Object.entries(cohorts)),
      nodes: new Map(),
      statuses,
      trust: {
        paths: { ledger: LEDGER },
        ledger: { records: new Map(records.map((one) => [one.entry.recordId, one])) },
      },
    });

  beforeEach(() => {
    said.length = 0;
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.analyse.mockResolvedValue(analysisOf());
    mocks.itemIdsOf.mockReturnValue(undefined);
    mocks.requireRegistry.mockReturnValue(registry);
    mocks.approvedIntentOf.mockReturnValue(undefined);
    mocks.retirement.mockImplementation((id: string) => ({ retired: id }));
    mocks.signAndAppend.mockReturnValue("batch-3");
  });

  it("asks for the items to retire: by position or by --item, --case, --judge or --tag", async () => {
    for (const [positionals, values] of [
      [["deprecate"], { reason: "r" }],
      [[], { reason: "r" }],
    ] as const) {
      const error = await refusal(evalDeprecateCommand(contextOf([...positionals], values)));

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.missing-argument"]);
      expect(error?.message).toBe(
        "name the items to retire: agboss eval deprecate <item-id>… (or --case <names>, --judge <names>, --tag <tag>) --reason <text> — see agboss help eval deprecate",
      );
    }
    for (const flag of ["item", "case", "judge", "tag"]) {
      mocks.itemIdsOf.mockReturnValue([`judge:from-${flag}`]);

      const outcome = await evalDeprecateCommand(
        contextOf(["deprecate"], { reason: "r", [flag]: "x", key: "/k" }),
      );

      expect((outcome.result as { retired: string[] }).retired, flag).toEqual([
        `judge:from-${flag}`,
      ]);
    }
    expect(mocks.analyse).toHaveBeenCalledTimes(4);
  });

  it("asks for the reason, before anything is analysed", async () => {
    for (const values of [{}, { reason: "" }]) {
      const error = await refusal(
        evalDeprecateCommand(contextOf(["deprecate", "judge:j"], values)),
      );

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.missing-argument"]);
      expect(error?.message).toBe(
        "--reason <text> says why the item is retired — see agboss help eval deprecate",
      );
    }
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("retires the items named by position and by flag, each once, in the order given, and signs them as one batch", async () => {
    mocks.itemIdsOf.mockReturnValue(["judge:b", "judge:a"]);

    const outcome = await evalDeprecateCommand(
      contextOf(["deprecate", "judge:a", "judge:c"], { reason: "old", key: "/k" }),
    );

    expect(mocks.retirement.mock.calls.map((call) => call[0] as unknown)).toEqual([
      "judge:a",
      "judge:c",
      "judge:b",
    ]);
    const [, , usedRegistry, items, command] = mocks.signAndAppend.mock.calls[0] as unknown[];
    expect([usedRegistry, items, command]).toEqual([
      registry,
      [{ retired: "judge:a" }, { retired: "judge:c" }, { retired: "judge:b" }],
      "eval deprecate",
    ]);
    expect(said).toEqual([`retired 3 items in batch batch-3 → ${LEDGER}`]);
    expect(outcome).toEqual({
      result: { retired: ["judge:a", "judge:c", "judge:b"], batchId: "batch-3" },
      modified: [LEDGER],
    });
    expect(mocks.itemIdsOf.mock.calls[0]?.[2]).toBe("eval deprecate");
  });

  it("says in the reason what supersedes the item, when something does", async () => {
    await evalDeprecateCommand(
      contextOf(["deprecate", "judge:a"], { reason: "old", "superseded-by": "judge:b" }),
    );
    await evalDeprecateCommand(contextOf(["deprecate", "judge:a"], { reason: "old" }));

    expect(mocks.retirement.mock.calls.map((call) => call[3] as unknown)).toEqual([
      "old (superseded by judge:b)",
      "old",
    ]);
    expect(mocks.requireHuman.mock.calls[0]?.[3]).toBe(
      'agboss eval deprecate judge:a --reason "old (superseded by judge:b)" --key <your hardware key>',
    );
  });

  it("asks the registry, and a person's touch with the command to hand over", async () => {
    await evalDeprecateCommand(contextOf(["deprecate", "judge:a", "judge:b"], { reason: "old" }));

    const found = (await (mocks.analyse.mock.results[0]?.value as Promise<{ trust: unknown }>))
      .trust;
    expect(mocks.requireRegistry).toHaveBeenCalledWith(found, "eval deprecate");
    expect(mocks.requireHuman.mock.calls[0]?.slice(1)).toEqual([
      found,
      "eval deprecate",
      'agboss eval deprecate judge:a judge:b --reason "old" --key <your hardware key>',
    ]);
  });

  describe("a case or a suite's policy", () => {
    const run = (ids: string[], values: OptionValues = {}) =>
      evalDeprecateCommand(contextOf(["deprecate", ...ids], { reason: "old", ...values }));

    it("is retired under an approved intent change, which every one needs: none was named", async () => {
      mocks.analyse.mockResolvedValue(
        analysisOf(
          [
            record("case:s/a", { cohorts: ["region:eu"] }),
            record("case:s/b", { isInvariant: true }),
            record("case:s/b", {
              changeKind: ChangeKind.Retire,
              cohorts: ["region:us"],
              previous: [],
            }),
            record("suite-policy:s"),
          ],
          { "case:s/a": ["tier:gold"] },
        ),
      );

      const error = await refusal(run(["case:s/a", "case:s/b", "suite-policy:s", "judge:j"]));

      expect([error?.kind, error?.code]).toEqual(["usage", "eval.intent-required"]);
      expect(error?.message).toBe(
        intentRequiredMessage("eval deprecate", [
          {
            itemId: "case:s/a",
            moves: ["retirement"],
            baseCohorts: ["region:eu"],
            invariant: false,
          },
          { itemId: "case:s/b", moves: ["retirement"], baseCohorts: ["*"], invariant: true },
          { itemId: "suite-policy:s", moves: ["retirement"], baseCohorts: ["*"], invariant: false },
        ]),
      );
      expect(mocks.signAndAppend).not.toHaveBeenCalled();
    });

    it("guards an invariant by the cohorts it has now: the intent message says so", async () => {
      mocks.analyse.mockResolvedValue(
        analysisOf([record("case:s/a")], { "case:s/a": ["security"] }),
      );

      const error = await refusal(run(["case:s/a"]));

      expect(error?.message).toBe(
        intentRequiredMessage("eval deprecate", [
          { itemId: "case:s/a", moves: ["retirement"], baseCohorts: ["*"], invariant: true },
        ]),
      );
    });

    it("is retired under the intent change --intent names, whose scope must cover each; the judges beside them are retired under none", async () => {
      mocks.approvedIntentOf.mockReturnValue({ itemId: "intent-change:w/i", current: {} });
      // the suite's policy is retired with the suite's active cases beside it: those of suite s, signed and not retired
      const live = { entry: { changeKind: ChangeKind.Structural } };
      const closed = { entry: { changeKind: ChangeKind.Retire } };
      mocks.analyse.mockResolvedValue(
        analysisOf([record("case:s/a", { cohorts: ["region:eu"] })], {}, [
          { itemId: "case:s/b", heads: [live] },
          { itemId: "case:s/a", heads: [live] },
          { itemId: "case:s/gone", heads: [closed] },
          { itemId: "case:other/c", heads: [live] },
        ]),
      );

      await run(["case:s/a", "judge:j", "suite-policy:s"], { intent: "w/i" });

      expect(mocks.approvedIntentOf.mock.calls[0]?.[2]).toBe("eval deprecate");
      expect(mocks.requireCovered).toHaveBeenCalledWith(
        "eval deprecate",
        { itemId: "intent-change:w/i", current: {} },
        [
          {
            itemId: "case:s/a",
            moves: ["retirement"],
            baseCohorts: ["region:eu"],
            invariant: false,
          },
          {
            itemId: "suite-policy:s",
            moves: ["retirement"],
            baseCohorts: [],
            suiteCaseIds: ["case:s/a", "case:s/b"],
            invariant: false,
          },
        ],
      );
      expect(
        mocks.retirement.mock.calls.map((call) => [
          call[0] as unknown,
          call[4] as unknown,
          call[5] as unknown,
        ]),
      ).toEqual([
        ["case:s/a", "intent-change:w/i", ChangeKind.Retire],
        ["judge:j", undefined, ChangeKind.Retire],
        ["suite-policy:s", "intent-change:w/i", ChangeKind.Retire],
      ]);
    });

    it("holds the intent change's scope to the cohorts of the live approvals only: a retirement that replaced nothing is no approval", async () => {
      mocks.approvedIntentOf.mockReturnValue({ itemId: "intent-change:w/i", current: {} });
      mocks.analyse.mockResolvedValue(
        analysisOf([
          record("case:s/a", { cohorts: ["region:eu"] }),
          record("case:s/a", { changeKind: ChangeKind.Retire, cohorts: ["region:us"] }),
        ]),
      );

      await run(["case:s/a"], { intent: "w/i" });

      expect(mocks.requireCovered.mock.calls[0]?.[2]).toEqual([
        { itemId: "case:s/a", moves: ["retirement"], baseCohorts: ["region:eu"], invariant: false },
      ]);
    });

    it("is retired from a project that has no ledger at all: there is nothing to replace", async () => {
      mocks.analyse.mockResolvedValue(
        asFixture({
          surfaces,
          cohorts: new Map(),
          trust: { paths: { ledger: LEDGER }, ledger: undefined },
        }),
      );

      await run(["judge:j"]);

      expect(mocks.retirement.mock.calls[0]?.[1]).toEqual(new Map());
    });

    it("is refused an --intent where no item chosen is one", async () => {
      mocks.approvedIntentOf.mockReturnValue({ itemId: "intent-change:w/i", current: {} });

      const error = await refusal(run(["judge:j"], { intent: "w/i" }));

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
      expect(error?.message).toBe(
        "--intent names the intent change a case or a suite's policy is retired under; no item chosen is one — see agboss help eval deprecate",
      );
      expect(mocks.requireCovered).not.toHaveBeenCalled();
    });

    it("is retired by the judges alone with no intent change at all", async () => {
      await run(["judge:j", "judge:k"]);

      expect(mocks.requireCovered).not.toHaveBeenCalled();
      expect(
        mocks.retirement.mock.calls.map((call) => [call[4] as unknown, call[5] as unknown]),
      ).toEqual([
        [undefined, ChangeKind.Retire],
        [undefined, ChangeKind.Retire],
      ]);
    });
  });

  describe("an invariant", () => {
    const run = (ids: string[], values: OptionValues = {}) =>
      evalDeprecateCommand(
        contextOf(["deprecate", ...ids], { reason: "obsolete", invariant: true, ...values }),
      );
    const guarding = (id: string) => record(id, { isInvariant: true });

    it("is retired under no intent change, after a banner that says what is being retired and why", async () => {
      mocks.analyse.mockResolvedValue(analysisOf([guarding("case:s/a"), guarding("case:s/b")]));

      await run(["case:s/a", "case:s/b"]);

      expect(said[0]).toBe(
        'RETIRING AN INVARIANT: case:s/a, case:s/b stops guarding the suite for good, recorded as invariant-retire with the reason "obsolete"; touch the key only if that is meant',
      );
      expect(
        mocks.retirement.mock.calls.map((call) => [call[4] as unknown, call[5] as unknown]),
      ).toEqual([
        [undefined, ChangeKind.InvariantRetire],
        [undefined, ChangeKind.InvariantRetire],
      ]);
      expect(mocks.approvedIntentOf).not.toHaveBeenCalled();
    });

    it("is refused where an intent change is named: no intent change covers an invariant", async () => {
      mocks.analyse.mockResolvedValue(analysisOf([guarding("case:s/a")]));

      const error = await refusal(run(["case:s/a"], { intent: "w/i" }));

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
      expect(error?.message).toBe(
        "--invariant retires an invariant under no intent change: drop --intent (no intent change covers an invariant) — see agboss help eval deprecate",
      );
      expect(said).toEqual([]);
    });

    it("is refused for an item that is not a case guarding an invariant, naming each", async () => {
      mocks.analyse.mockResolvedValue(
        analysisOf(
          [
            guarding("case:s/a"),
            record("case:s/plain"),
            record("case:s/was", { isInvariant: true }),
            record("case:s/was", { changeKind: ChangeKind.Retire }),
            guarding("judge:j"),
          ],
          { "case:s/cohort": ["security"] },
        ),
      );

      const one = await refusal(run(["case:s/a", "case:s/plain"]));
      const several = await refusal(run(["case:s/a", "case:s/plain", "judge:j"]));
      const viaCohort = await refusal(run(["case:s/cohort"]));

      expect([one?.kind, one?.code]).toEqual(["usage", "usage.option-value"]);
      expect(one?.message).toBe(
        "--invariant retires cases that guard an invariant; case:s/plain is not one: retire it without --invariant — see agboss help eval deprecate",
      );
      expect(several?.message).toBe(
        "--invariant retires cases that guard an invariant; case:s/plain, judge:j are not one: retire it without --invariant — see agboss help eval deprecate",
      );
      expect(viaCohort).toBeUndefined();
      expect(said[0]).toContain("RETIRING AN INVARIANT: case:s/cohort");
      expect(said).toHaveLength(2);
    });

    it("counts only the live approvals of a case: a retirement that carried the flag is not one", async () => {
      mocks.analyse.mockResolvedValue(
        analysisOf([record("case:s/r", { changeKind: ChangeKind.Retire, isInvariant: true })]),
      );

      const error = await refusal(run(["case:s/r"]));

      expect(error?.message).toContain("case:s/r is not one");
    });
  });
});
