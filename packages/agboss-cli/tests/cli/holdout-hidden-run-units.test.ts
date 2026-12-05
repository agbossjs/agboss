/**
 * #1468 AC2: what the hidden run refuses before it loads anything of the suite: a record that is no case, and a suite that is
 * no suite. Every refusal is `eval.holdout-unavailable` / `run-failed`, never a run that is shorter than the set.
 */
import { dirname, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HoldoutRefusal, HoldoutUnavailableError } from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const found = vi.hoisted(() => ({
  suites: [] as unknown[],
  meta: undefined as undefined | { value: unknown },
  hidden: undefined as undefined | { value: unknown },
}));
vi.mock("@agboss/core/internal", async (importOriginal) => {
  const real = await importOriginal<typeof import("@agboss/core/internal")>();
  return {
    ...real,
    loadEvalSuites: () => Promise.resolve(found.suites),
    evalSuiteOf: (...args: Parameters<typeof real.evalSuiteOf>) =>
      found.meta === undefined ? real.evalSuiteOf(...args) : found.meta.value,
    hiddenSuiteOf: (...args: Parameters<typeof real.hiddenSuiteOf>) =>
      found.hidden === undefined ? real.hiddenSuiteOf(...args) : found.hidden.value,
  };
});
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

  describe("with the suite and its hidden copy given", () => {
    const own = {
      name: "s",
      file: "/p/eval-suites/s.eval-suite.ts",
      suite: class Own {
        readonly marker = true;
      },
    };
    const hidden = class Hidden {
      readonly marker = true;
    };

    beforeEach(() => {
      found.suites = [own];
      found.hidden = { value: hidden };
    });
    afterEach(() => {
      found.meta = undefined;
      found.hidden = undefined;
    });

    it("is the hidden suite in the place of the project's own, with the application and the cassette folders beside the suite", async () => {
      found.meta = {
        value: { modelCassette: { dir: "snaps" }, toolCassette: "tools/recorded.json" },
      };

      const prepared = await preparedOf(context, "s", [
        asFixture<Parameters<typeof preparedOf>[2][number]>({ name: "c", record: { name: "c" } }),
      ]);

      expect(prepared.found).toEqual({ ...own, suite: hidden });
      expect(prepared.found.suite).toBe(hidden);
      expect(prepared.application).toBeDefined();
      expect(prepared.cassettes).toEqual([
        resolve("/p/eval-suites", "snaps"),
        dirname(resolve("/p/eval-suites", "tools/recorded.json")),
      ]);
    });

    it("names the default folder of the cassettes where the suite sets none, and no tool cassette's where it has none", async () => {
      found.meta = { value: { modelCassette: {} } };

      const prepared = await preparedOf(context, "s", []);

      expect(prepared.cassettes).toEqual([resolve("/p/eval-suites", "__snapshots__")]);
    });

    it("names the default folder, and no more, for a suite whose settings are not there to be read", async () => {
      found.meta = { value: undefined };

      const prepared = await preparedOf(context, "s", []);

      expect(prepared.cassettes).toEqual([resolve("/p/eval-suites", "__snapshots__")]);
    });
  });
});
