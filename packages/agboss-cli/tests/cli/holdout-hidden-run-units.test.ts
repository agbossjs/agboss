/**
 * #1468 AC2: what the hidden run refuses before it loads anything of the suite: a record that is no case, and a suite that is
 * no suite. Every refusal is `eval.holdout-unavailable` / `run-failed`, never a run that is shorter than the set.
 */
import { describe, expect, it, vi } from "vitest";
import { HoldoutRefusal, HoldoutUnavailableError } from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const found = vi.hoisted(() => ({ suites: [] as unknown[] }));
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  loadEvalSuites: () => Promise.resolve(found.suites),
}));
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: () =>
    Promise.resolve({
      application: class Application {
        readonly marker = true;
      },
    }),
}));

const { evalCasesOf, preparedOf } = await import("../../src/eval/holdout-hidden-run.js");

const caseOf = (record: unknown) =>
  asFixture<Parameters<typeof evalCasesOf>[0][number]>({
    name: "n",
    record,
    surfaceHash: "s",
    id: "h-n",
  });

const REFUSAL = new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });

describe("the hidden records as cases", () => {
  it("are the records themselves, in order, when each has a text name", () => {
    const one = { name: "a", turns: [] };
    const two = { name: "" };

    const cases = evalCasesOf([caseOf(one), caseOf(two)]);

    expect(cases).toEqual([one, two]);
    expect(cases[0]).toBe(one);
    expect(evalCasesOf([])).toEqual([]);
  });

  it("refuse the run, with the one refusal of a hidden run, when a record is none: no name, a name that is no text, no object", () => {
    for (const record of [
      {},
      { name: 5 },
      { name: null },
      { name: ["a"] },
      [],
      null,
      undefined,
      "a",
      7,
      true,
    ]) {
      let thrown: unknown;
      try {
        evalCasesOf([caseOf({ name: "fine" }), caseOf(record)]);
      } catch (error) {
        thrown = error;
      }

      expect(thrown, JSON.stringify(record)).toBeInstanceOf(HoldoutUnavailableError);
      expect((thrown as HoldoutUnavailableError).message).toBe(REFUSAL.message);
    }
  });
});

describe("the suite as it runs on the hidden cases", () => {
  const context = asFixture<CommandContext>({
    command: "eval run",
    values: {},
    positionals: [],
    io: { cwd: "/", env: {}, registerTypeScript: false },
    say: () => undefined,
    warn: () => undefined,
  });

  it("is refused when the application has no suite of that name", async () => {
    found.suites = [
      {
        name: "other",
        file: "/p/eval-suites/o.eval-suite.ts",
        suite: class Other {
          readonly marker = true;
        },
      },
    ];

    await expect(preparedOf(context, "s", [])).rejects.toThrow(REFUSAL.message);
    await expect(preparedOf(context, "s", [])).rejects.toBeInstanceOf(HoldoutUnavailableError);
  });

  it("is refused when the class that carries the name is no eval suite", async () => {
    found.suites = [
      {
        name: "s",
        file: "/p/eval-suites/s.eval-suite.ts",
        suite: class Plain {
          readonly marker = true;
        },
      },
    ];

    await expect(preparedOf(context, "s", [])).rejects.toBeInstanceOf(HoldoutUnavailableError);
  });
});
