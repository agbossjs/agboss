/** #1629 (verdict plumbing): each stage that stops keeps what it found, by code and item, in `result.problems`. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LanguageCheck } from "../../src/cli/check-language.js";
import type { CheckProblem } from "../../src/cli/check-problems.js";
import type { CommandContext } from "../../src/cli/context.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const compatibilityFindings = vi.fn();
vi.mock("../../src/cli/check-compatibility.js", () => ({
  compatibilityFindings: (...args: unknown[]) => compatibilityFindings(...args) as unknown,
}));

const { compatibilityStop, languageStop } = await import("../../src/cli/gate-stop.js");
const { gateStop, outcomeOf } = await import("../../src/cli/gate-stage.js");

const SECRET = "SECRET_CUSTOMER_PII_991";
const problem = (code: string, message = `${SECRET} said`): CheckProblem => ({
  file: "f.ts",
  code,
  message,
});
const context = asFixture<CommandContext>({ say: () => undefined });
const languageOf = (parts: Partial<LanguageCheck>): LanguageCheck =>
  asFixture<LanguageCheck>({
    file: "src/app.ts",
    assembly: { kind: "ok", assembled: {} },
    problems: [],
    warnings: [],
    ...parts,
  });

beforeEach(() => compatibilityFindings.mockReset());

describe("#1629: result.problems", () => {
  it("is what the language stage found, by code only", () => {
    const stop = languageStop(
      context,
      languageOf({ problems: [problem("workflow.cycle")] }),
      asFixture<GatesPolicy>({}),
    );

    expect(stop?.problems).toEqual([{ file: "f.ts", code: "workflow.cycle" }]);
  });

  it("extracts item ids only when the code starts with a ledger prefix", () => {
    const stop = languageStop(
      context,
      languageOf({ problems: [problem("x-eval.approval-stale", "case:s/c")] }),
      asFixture<GatesPolicy>({}),
    );

    expect(stop?.problems).toEqual([{ file: "f.ts", code: "x-eval.approval-stale" }]);
  });

  it("is the warnings the policy promoted, when those stopped the language stage", () => {
    const stop = languageStop(
      context,
      languageOf({ warnings: [problem("w.x")] }),
      asFixture<GatesPolicy>({ language: { warnings: "error" } }),
    );

    expect(stop?.problems).toEqual([{ file: "f.ts", code: "w.x" }]);
  });

  it("is what the compatibility stage found, and the warnings it promoted", () => {
    const policy = asFixture<GatesPolicy>({ compatibility: { against: ["s.json"] } });
    compatibilityFindings.mockReturnValue({
      problems: [problem("compat.removed")],
      warnings: [],
    });
    const found = compatibilityStop(context, languageOf({}), policy);
    compatibilityFindings.mockReturnValue({
      problems: [],
      warnings: [problem("federation.version-not-bumped")],
    });
    const promoted = compatibilityStop(
      context,
      languageOf({}),
      asFixture<GatesPolicy>({ compatibility: { against: ["s.json"], warnings: "error" } }),
    );

    expect(found.stop?.problems).toEqual([{ file: "f.ts", code: "compat.removed" }]);
    expect(promoted.stop?.problems).toEqual([
      { file: "f.ts", code: "federation.version-not-bumped" },
    ]);
  });

  it("is what the gate stage found, with the item of a ledger rule, on an unassembled application too", async () => {
    const checks = {
      kind: "checked",
      file: "f",
      checks: [],
      deferred: [],
      deferredItems: [],
      problems: [problem("eval.approval-stale", "case:s/c changed since record r approved it")],
    };
    const gated = await gateStop(
      asFixture<CommandContext>({ say: () => undefined }),
      "pull-request",
      asFixture<GatesPolicy>({}),
      [],
      (() => Promise.resolve(checks)) as never,
    );
    const unassembled = await gateStop(
      asFixture<CommandContext>({ say: () => undefined }),
      "pull-request",
      asFixture<GatesPolicy>({}),
      [],
      (() =>
        Promise.resolve({
          kind: "unassembled",
          file: "f",
          problems: [problem("check.x")],
        })) as never,
    );

    expect(gated.stop?.problems).toEqual([
      { file: "f.ts", code: "eval.approval-stale", itemId: "case:s/c" },
    ]);
    expect(unassembled.stop?.problems).toEqual([{ file: "f.ts", code: "check.x" }]);
  });

  it("reach the outcome's result with the stop, and are left out of it when a stop has none", () => {
    const failure = languageStop(
      context,
      languageOf({ problems: [problem("workflow.cycle")] }),
      asFixture<GatesPolicy>({}),
    );
    if (failure === undefined) throw new Error("no stop");

    const withProblems = outcomeOf("release", [], [], failure);
    const without = outcomeOf("release", [], [], { ...failure, problems: [] });
    const absent = outcomeOf("release", [], [], { failure: failure.failure, failedStage: "gate" });

    expect(withProblems.result).toMatchObject({
      problems: [{ file: "f.ts", code: "workflow.cycle" }],
    });
    expect(JSON.stringify(withProblems)).not.toContain(SECRET);
    expect("problems" in (without.result as object)).toBe(false);
    expect("problems" in (absent.result as object)).toBe(false);
  });
});
