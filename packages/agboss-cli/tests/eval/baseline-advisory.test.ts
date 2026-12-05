/**
 * #864, #1466, #1467: what a run says of the baseline it was compared with — the surfaces that moved and the approvals
 * the ledger holds against the surfaces now, said and never failed for; a surface that cannot be hashed is said, any
 * other failure is not swallowed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EvalRunReport } from "@agboss/core/eval";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import type { CompactBaselineSection } from "../../src/eval/baseline-compact.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  collectSurfaces: vi.fn(),
  trustGateOf: vi.fn(),
}));
vi.mock("../../src/eval/surfaces-cli.js", () => ({ collectSurfaces: mocks.collectSurfaces }));
vi.mock("../../src/eval/baseline-gate.js", () => ({ trustGateOf: mocks.trustGateOf }));

const { advisoriesOf } = await import("../../src/eval/baseline-advisory.js");

const surface = (itemId: string, hash: string) => [itemId, { itemId, hash }] as const;
const NOW = [
  surface("suite-policy:s", "p1"),
  surface("judge:j", "j1"),
  surface("case:s/a", "a1"),
  surface("case:s/b", "b1"),
  surface("case:other/a", "o1"),
];
const SAME = { "suite-policy:s": "p1", "judge:j": "j1", "case:s/a": "a1" };
const report = asFixture<EvalRunReport>({ suite: "s", cases: [{ name: "a" }] });
const sectionOf = (surfaces: Record<string, string>) =>
  asFixture<CompactBaselineSection>({ surfaces });
const context = {} as CommandContext;

beforeEach(() => {
  mocks.collectSurfaces.mockReset();
  mocks.trustGateOf.mockReset();
  mocks.collectSurfaces.mockResolvedValue({ surfaces: new Map(NOW), root: "/project" });
  mocks.trustGateOf.mockReturnValue({ blocking: [], notes: [], ledger: undefined });
});

describe("advisoriesOf", () => {
  it("says nothing when the surfaces are the baseline's and nothing is unsigned; cases that did not run and other suites' are out of scope", async () => {
    expect(await advisoriesOf(context, { report, section: sectionOf(SAME) })).toEqual([]);
  });

  it("asks the gate about this suite, the cases that ran and a project that has a baseline", async () => {
    await advisoriesOf(context, { report, section: sectionOf(SAME) });

    expect(mocks.collectSurfaces).toHaveBeenCalledWith(context, { suite: "s" });
    expect(mocks.trustGateOf).toHaveBeenCalledWith(context, "/project", {
      name: "s",
      surfaces: new Map(NOW),
      ran: ["a"],
      hasBaseline: true,
    });
  });

  it("names the surfaces that moved since the baseline, as the baseline's", async () => {
    const [message, ...rest] = await advisoriesOf(context, {
      report,
      section: sectionOf({ ...SAME, "case:s/a": "old", "judge:j": "older" }),
    });

    expect(rest).toEqual([]);
    expect(message).toContain("the baseline");
    expect(message).toContain("case:s/a");
    expect(message).toContain("judge:j");
    expect(message).not.toContain("suite-policy:s");
  });

  it("names a surface of a case that ran and is not in the baseline, but never one that did not run", async () => {
    const withoutA = { "suite-policy:s": "p1", "judge:j": "j1" };
    const [message] = await advisoriesOf(context, { report, section: sectionOf(withoutA) });

    expect(message).toContain("case:s/a");
    expect(message).not.toContain("case:s/b");
    expect(message).not.toContain("case:other/a");
  });

  it("adds what the ledger holds against the surfaces, each with what it blocks", async () => {
    mocks.trustGateOf.mockReturnValue({
      blocking: ["case:s/a is stale", "judge:j is unsigned"],
      notes: [],
      ledger: undefined,
    });

    expect(await advisoriesOf(context, { report, section: sectionOf(SAME) })).toEqual([
      "case:s/a is stale — a baseline cannot be saved until it is signed",
      "judge:j is unsigned — a baseline cannot be saved until it is signed",
    ]);
  });

  it("says that the surfaces were not checked when one cannot be hashed", async () => {
    mocks.collectSurfaces.mockRejectedValue(
      new CliError("language", "eval.surface-uncanonical", "case a holds a function"),
    );

    expect(await advisoriesOf(context, { report, section: sectionOf(SAME) })).toEqual([
      "the baseline's surfaces were not checked: case a holds a function",
    ]);
  });

  it("does not swallow another failure: another CliError code, or an error of another kind", async () => {
    mocks.collectSurfaces.mockRejectedValueOnce(new CliError("language", "eval.other", "x"));
    await expect(advisoriesOf(context, { report, section: sectionOf(SAME) })).rejects.toThrow("x");
    mocks.collectSurfaces.mockRejectedValueOnce(new Error("boom"));
    await expect(advisoriesOf(context, { report, section: sectionOf(SAME) })).rejects.toThrow(
      "boom",
    );
  });
});
