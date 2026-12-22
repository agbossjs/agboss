/** #1625 AC5 — the pure parts of `agboss test`: the report read from the runner's JSON, and component names resolved to the tests that cover them. */
import { afterAll, describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { resolveTargets } from "../../src/test/targets.js";
import { reportOf } from "../../src/test/vitest-json.js";
import { freshRoot, removeRoots, STATIC_PROJECT, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const raw = (files: unknown): string => JSON.stringify({ testResults: files });

describe("AC5: the report of the runner", () => {
  it("AC5: per-file counts, one record per failed test, the cassette diff lines of a stale cassette", () => {
    const text = raw([
      {
        name: "/p/tests/a.test.ts",
        status: "passed",
        assertionResults: [
          { status: "passed", fullName: "a" },
          { status: "pending", fullName: "b" },
        ],
      },
      {
        name: "/p/tests/b.test.ts",
        status: "failed",
        assertionResults: [
          {
            status: "failed",
            fullName: "stale",
            failureMessages: [
              "StaleCassetteError: vcr.stale-cassette: f.cassette.json: refund-agent changed since it was recorded (prompt) — re-record\n  closest recording: #0\n  model: a -> b\n    at x.ts:1",
            ],
          },
          {
            status: "failed",
            fullName: "plain",
            failureMessages: ["expected 1 to be 2\n    at y.ts:2"],
          },
        ],
      },
      {
        name: "/p/tests/c.test.ts",
        status: "failed",
        message: "Cannot find module",
        assertionResults: [],
      },
    ]);

    const report = reportOf(text, "/p");

    expect(report?.files).toEqual([
      { file: "tests/a.test.ts", passed: 1, failed: 0, skipped: 1 },
      { file: "tests/b.test.ts", passed: 0, failed: 2, skipped: 0 },
      { file: "tests/c.test.ts", passed: 0, failed: 0, skipped: 0 },
    ]);
    expect(report?.totals).toEqual({ passed: 1, failed: 3, skipped: 1 });
    expect(report?.failures[0]).toMatchObject({
      file: "tests/b.test.ts",
      test: "stale",
      code: "vcr.stale-cassette",
    });
    expect(report?.failures[0]?.cassetteDiff).toEqual([
      "  closest recording: #0",
      "  model: a -> b",
    ]);
    expect(report?.failures[1]).toEqual({
      file: "tests/b.test.ts",
      test: "plain",
      message: "expected 1 to be 2",
    });
    expect(report?.failures[2]).toMatchObject({ test: "(file)", message: "Cannot find module" });
  });

  it("AC5: text that is no report is undefined", () => {
    expect(() => reportOf("not json", "/p")).toThrowError("the test runner's report is not JSON");
    expect(reportOf("{}", "/p")).toBeUndefined();
  });
});

describe("AC5: names resolve to the tests that cover them", () => {
  const root = freshRoot("test-targets");
  writeFiles(root, STATIC_PROJECT);
  const resolve = (...typed: string[]) =>
    resolveTargets(root, root, typed, () => `${root}/src/desk.application.ts`);

  it("AC5: a kebab name and a class name give the covering test file; a file passes as it is", () => {
    expect(resolve("billing-agent").filters).toEqual(["tests/billing.agent.test.ts"]);
    expect(resolve("BillingAgent").filters).toEqual(["tests/billing.agent.test.ts"]);
    expect(resolve("tests/billing.agent.test.ts", "tests/*.test.ts").filters).toEqual([
      "tests/billing.agent.test.ts",
      "tests/*.test.ts",
    ]);
  });

  it("AC5: a component with no test is test.missing (exit 7) with the command that writes one", () => {
    const thrown = (() => {
      try {
        resolve("refund-tool");
      } catch (error) {
        return error as CliError;
      }
      return undefined;
    })();

    expect(thrown).toMatchObject({ kind: "gate", code: "test.missing" });
    expect(thrown?.advice.nextCommand).toBe("agboss generate test src/refund.tool.ts");
  });

  it("AC5: a name that is nothing is test.target-not-found (exit 2) naming the closest", () => {
    expect(() => resolve("billing-agnt")).toThrowError(/billing-agnt/);
    try {
      resolve("billing-agnt");
    } catch (error) {
      expect(error).toMatchObject({ kind: "usage", code: "test.target-not-found" });
      expect((error as CliError).advice.details).toEqual({ closest: "billing-agent" });
    }
  });
});
