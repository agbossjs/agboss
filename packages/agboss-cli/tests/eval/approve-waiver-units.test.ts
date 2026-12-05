/**
 * #864, #1466 AC7: the waiver of a baseline — what it asks for, the dates it accepts (never open-ended), which section of the
 * baseline it speaks for, and what it signs: the metrics of the anchor as they stand, until an instant, over the waiver before.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { ChangeKind } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    analyse: vi.fn(),
    requireRegistry: vi.fn(),
    requireHuman: vi.fn(),
    signAndAppend: vi.fn(),
    defaultBaselinePathOf: vi.fn(),
    existingBaselineOf: vi.fn(),
    metricsOfSection: vi.fn(),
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
vi.mock("../../src/eval/baseline.js", () => ({
  defaultBaselinePathOf: lazy("defaultBaselinePathOf"),
}));
vi.mock("../../src/eval/baseline-save.js", () => ({
  existingBaselineOf: lazy("existingBaselineOf"),
}));
vi.mock("../../src/eval/baseline-waivers.js", () => ({
  MAX_WAIVER_DAYS: 90,
  metricsOfSection: lazy("metricsOfSection"),
}));

const { approveWaiverCommand } = await import("../../src/eval/approve-waiver.js");

const NOW = new Date("2027-01-01T12:00:00.000Z");
const DAY = 86_400_000;
const said: string[] = [];
const contextOf = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "eval approve",
    values,
    positionals: [],
    io: { cwd: "/p", env: {} },
    say: (line: string) => said.push(line),
  });
const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );
const GOOD = { baseline: "desk", reason: "model got dearer", until: "2027-02-01", key: "/k" };

describe("eval approve --baseline", () => {
  const section = (parts: object = {}) => ({
    cases: [
      { caseId: "a", metrics: { usd: 3 } },
      { caseId: "b", metrics: { usd: 5 } },
      { caseId: "c" },
      { caseId: "d" },
    ],
    anchor: { a: { usd: 2 }, c: { usd: 7 } },
    other: "kept",
    ...parts,
  });
  const baselineOf = (sections: Record<string, unknown>) => ({ sections });
  const registry = { registry: true };
  const ledger = { paths: { ledger: "/p/eval/approvals.jsonl" }, ledger: { records: new Map() } };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    said.length = 0;
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.defaultBaselinePathOf.mockReturnValue("eval-suites/baselines/desk.baseline.json");
    mocks.existingBaselineOf.mockReturnValue(
      baselineOf({ full: section(), core: section({ other: "core" }) }),
    );
    mocks.metricsOfSection.mockReturnValue({ usd: 2 });
    mocks.analyse.mockResolvedValue({ trust: ledger });
    mocks.requireRegistry.mockReturnValue(registry);
    mocks.signAndAppend.mockReturnValue("batch-9");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks for the suite and the reason, both: a waiver names what it loosens and says why", async () => {
    for (const values of [
      { until: "2027-02-01" },
      { baseline: "", reason: "r", until: "2027-02-01" },
      { baseline: "desk", until: "2027-02-01" },
      { baseline: "desk", reason: "   ", until: "2027-02-01" },
    ]) {
      const error = await refusal(approveWaiverCommand(contextOf(values)));

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.missing-argument"]);
      expect(error?.message).toBe(
        "a waiver names the suite and says why: agboss eval approve --baseline <suite> --until <date> --reason <text> --key <path> — see agboss help eval approve",
      );
    }
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("is refused for an --until that is not a date ahead of now: none, text, now, or the past", async () => {
    for (const until of [undefined, "", "soon", "2026-12-31", "2027-01-01T12:00:00.000Z"]) {
      const error = await refusal(approveWaiverCommand(contextOf({ ...GOOD, until })));

      expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
      expect(error?.message).toBe(
        `--until needs an ISO 8601 date or date-time ahead of now (2027-01-31 or 2027-01-31T18:00:00Z), got "${until ?? ""}" — see agboss help eval approve`,
      );
    }
  });

  it("is refused for an --until more than 90 days away: a loosening is time-boxed; 90 days is the last day it takes", async () => {
    const error = await refusal(
      approveWaiverCommand(
        contextOf({ ...GOOD, until: new Date(NOW.getTime() + 90 * DAY + 1).toISOString() }),
      ),
    );

    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe(
      "--until is more than 90 days away: a loosening of a baseline is time-boxed — sign a new waiver when this one runs out — see agboss help eval approve",
    );
    const last = new Date(NOW.getTime() + 90 * DAY).toISOString();
    const outcome = await approveWaiverCommand(contextOf({ ...GOOD, until: last }));
    expect((outcome.result as { expiresAt: string }).expiresAt).toBe(last);
    const soon = new Date(NOW.getTime() + 1).toISOString();
    expect(
      (
        (await approveWaiverCommand(contextOf({ ...GOOD, until: soon }))).result as {
          expiresAt: string;
        }
      ).expiresAt,
    ).toBe(soon);
  });

  it("expires at the instant of --until as an ISO text, whatever form it was given in", async () => {
    const outcome = await approveWaiverCommand(
      contextOf({ ...GOOD, until: "2027-01-31T18:00:00+02:00" }),
    );

    expect((outcome.result as { expiresAt: string }).expiresAt).toBe("2027-01-31T16:00:00.000Z");
  });

  it("speaks for the full section of the baseline, else the core one, else the tier --tier names; only core and full are tiers", async () => {
    const tierOf = async (values: object = {}) =>
      ((await approveWaiverCommand(contextOf({ ...GOOD, ...values }))).result as { tier: string })
        .tier;

    expect(await tierOf()).toBe("full");
    mocks.existingBaselineOf.mockReturnValue(baselineOf({ core: section() }));
    expect(await tierOf()).toBe("core");
    mocks.existingBaselineOf.mockReturnValue(baselineOf({ full: section(), core: section() }));
    expect(await tierOf({ tier: "core" })).toBe("core");
    expect(await tierOf({ tier: "full" })).toBe("full");

    const error = await refusal(approveWaiverCommand(contextOf({ ...GOOD, tier: "gold" })));
    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe("--tier is core or full — see agboss help eval approve");
  });

  it("is refused where the suite has no baseline: a waiver loosens one that exists", async () => {
    mocks.existingBaselineOf.mockReturnValue(undefined);

    const error = await refusal(approveWaiverCommand(contextOf(GOOD)));

    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe(
      "desk has no baseline at eval-suites/baselines/desk.baseline.json: a waiver loosens one that exists (agboss eval run --suite desk --save-baseline first) — see agboss help eval approve",
    );
    expect(mocks.existingBaselineOf).toHaveBeenCalledWith(
      expect.anything(),
      "eval-suites/baselines/desk.baseline.json",
    );
    expect(mocks.defaultBaselinePathOf).toHaveBeenCalledWith(expect.anything(), "desk");
  });

  it("is refused where the baseline has no section to waive, naming the tier that was asked for", async () => {
    mocks.existingBaselineOf.mockReturnValue(baselineOf({}));
    const none = await refusal(approveWaiverCommand(contextOf(GOOD)));
    mocks.existingBaselineOf.mockReturnValue(baselineOf({ full: section() }));
    const asked = await refusal(approveWaiverCommand(contextOf({ ...GOOD, tier: "core" })));

    expect(none?.message).toBe(
      "the baseline eval-suites/baselines/desk.baseline.json has no full or core section to waive — see agboss help eval approve",
    );
    expect(asked?.message).toBe(
      "the baseline eval-suites/baselines/desk.baseline.json has no core section to waive — see agboss help eval approve",
    );
  });

  it("records the metrics of the anchor as they stand: each case at its anchor, the case that has none as it is", async () => {
    await approveWaiverCommand(contextOf(GOOD));

    expect(mocks.metricsOfSection).toHaveBeenCalledWith({
      cases: [
        { caseId: "a", metrics: { usd: 2 } },
        { caseId: "b", metrics: { usd: 5 } },
        { caseId: "c", metrics: { usd: 7 } },
        { caseId: "d" },
      ],
      anchor: { a: { usd: 2 }, c: { usd: 7 } },
      other: "kept",
    });
  });

  it("reads only this suite of the project, and asks the registry and a person's touch, naming the command to hand over", async () => {
    await approveWaiverCommand(contextOf(GOOD));

    expect(mocks.analyse.mock.calls[0]?.[0]).toMatchObject({ values: { ...GOOD, suite: "desk" } });
    expect(mocks.requireRegistry).toHaveBeenCalledWith(ledger, "eval approve");
    const [, trust, command, next] = mocks.requireHuman.mock.calls[0] as unknown[];
    expect([trust, command]).toEqual([ledger, "eval approve"]);
    expect(next).toBe(
      'agboss eval approve --baseline desk --until 2027-02-01T00:00:00.000Z --reason "model got dearer" --key <your hardware key>',
    );
  });

  it("signs a waiver of the baseline's item, bound to the suite, the tier, the metrics and the instant, over the waiver before it", async () => {
    const previous = [{ entry: { recordId: "w1" } }];
    mocks.analyse.mockResolvedValue({
      trust: {
        paths: { ledger: "/p/eval/approvals.jsonl" },
        ledger: {
          records: new Map([
            ["w1", { entry: { recordId: "w1", itemId: "baseline:desk", previousRecordIds: [] } }],
            ["x", { entry: { recordId: "x", itemId: "baseline:other", previousRecordIds: [] } }],
          ]),
        },
      },
    });
    mocks.analyse.mockResolvedValueOnce({
      trust: {
        paths: { ledger: "/p/eval/approvals.jsonl" },
        ledger: {
          records: new Map([
            ["w1", previous[0]],
            ["x", { entry: { recordId: "x", itemId: "baseline:other", previousRecordIds: [] } }],
          ]),
        },
      },
    });
    (previous[0] as { entry: object }).entry = {
      recordId: "w1",
      itemId: "baseline:desk",
      previousRecordIds: [],
    };

    await approveWaiverCommand(contextOf({ ...GOOD, reason: "  model got dearer  " }));

    const [, , usedRegistry, items, command] = mocks.signAndAppend.mock.calls[0] as unknown[];
    expect([usedRegistry, command]).toEqual([registry, "eval approve"]);
    expect(items).toEqual([
      {
        itemId: "baseline:desk",
        itemKind: "baseline",
        surfaceHash: createHash("sha256")
          .update(
            JSON.stringify({
              suite: "desk",
              tier: EvalTier.Full,
              preLooseningMetric: { usd: 2 },
              expiresAt: "2027-02-01T00:00:00.000Z",
            }),
          )
          .digest("hex"),
        previous,
        changeKind: ChangeKind.Waiver,
        reason: "model got dearer",
        preLooseningMetric: { usd: 2 },
        expiresAt: "2027-02-01T00:00:00.000Z",
      },
    ]);
  });

  it("replaces nothing where the project has no ledger or no waiver yet", async () => {
    mocks.analyse.mockResolvedValue({ trust: { paths: { ledger: "/p/l" }, ledger: undefined } });

    await approveWaiverCommand(contextOf(GOOD));

    expect(
      (mocks.signAndAppend.mock.calls[0]?.[3] as { previous: unknown[] }[])[0]?.previous,
    ).toEqual([]);
  });

  it("says what it signed, until when, and where, and returns it", async () => {
    const outcome = await approveWaiverCommand(contextOf(GOOD));

    expect(said).toEqual([
      'signed a waiver of baseline:desk until 2027-02-01T00:00:00.000Z (full section, metrics as they were: {"usd":2}) in batch batch-9 → /p/eval/approvals.jsonl',
    ]);
    expect(outcome).toEqual({
      result: {
        waiver: "baseline:desk",
        expiresAt: "2027-02-01T00:00:00.000Z",
        tier: "full",
        preLooseningMetric: { usd: 2 },
        batchId: "batch-9",
      },
      modified: ["/p/eval/approvals.jsonl"],
    });
  });
});
