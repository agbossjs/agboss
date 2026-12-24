/**
 * #1625: `testWith` runs on stores in memory whatever the application lists. In this repository a test "on SQLite" that
 * forgets `storage: "listed"` would stay green and prove nothing about SQLite, so every `testWith` of an application that
 * lists a store names its stores, wherever the application comes from (a fixture, a factory); each test of a call that does
 * not fails with the place of the call and the remedy. `testWith` is seen through the one call it makes of vitest,
 * `test.extend({ testSetup })`.
 *
 * This file imports nothing of the source: a module a setup file has loaded is one no `vi.mock` of a test replaces. The
 * rule (`named-storage-rule.ts`) is loaded inside the test, after its mocks.
 *
 * It is on in the core and CLI suites; the mutation and sabotage configs run the same files, and the examples (tests as a
 * project writes them) have a suite of their own without it.
 *
 * Two things it does not see were gone through by hand on 2026-12-24. Direct `TestEnvironment.of` and `verifyCrashRecovery`
 * calls: only the tests of the replacement itself make them on listed stores without saying so (test-with-storage,
 * run-profile). A storage that a profile alone names: no `testWith` selects one but in test-with-storage.
 */
import { test } from "vitest";

type Fixtures = Parameters<typeof test.extend>[0];

interface TestSetup {
  readonly application: abstract new (...args: never[]) => unknown;
  readonly options: object;
}

const isTestSetup = (value: unknown): value is TestSetup =>
  typeof value === "object" && value !== null && "application" in value && "options" in value;

/** Where `testWith` was called: the first frame below this file's and its own. */
const callOf = (stack: string | undefined): string | undefined =>
  stack
    ?.split("\n")
    .slice(1)
    .find((line) => !/testing\/test-with\.|setup\/named-storage\.ts/.test(line))
    ?.replace(/^\s*at /, "");

const extend = test.extend.bind(test);

/** The fixtures of `testWith`, its `testSetup` checked before the application is assembled. */
function checked(fixtures: Fixtures, setup: TestSetup): Fixtures {
  const call = callOf(new Error("testWith").stack);
  return {
    ...fixtures,
    testSetup: async (
      { task }: { readonly task: { readonly file: { readonly filepath: string } } },
      use: (value: TestSetup) => Promise<void>,
    ): Promise<void> => {
      const { assertStorageNamed } = await import("./named-storage-rule.js");
      assertStorageNamed(setup.application, setup.options, call ?? task.file.filepath);
      await use(setup);
    },
  };
}

Object.assign(test, {
  extend: (fixtures: Fixtures): unknown => {
    const setup: unknown = "testSetup" in fixtures ? fixtures.testSetup : undefined;
    return extend(isTestSetup(setup) ? checked(fixtures, setup) : fixtures);
  },
});
