/** #1471 — a refusal of the erasure engine as `agboss erase` tells it: its own code and exit, ids and never a stored text. */
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { erasureFailure } from "../../src/erase-edges.js";

describe("#1471: the executions an erasure failed at", () => {
  const failedAt = (step: string) =>
    erasureFailure(
      Object.assign(new Error("1 execution(s) failed (run-b) — a stored text"), {
        code: "erasure.trees-failed",
        executionIds: ["run-b"],
        jobId: "job-1",
        step,
      }),
      [
        ["tenant", "acme"],
        ["owner", "u-1"],
      ],
    ) as CliError;

  it.each(["cancel", "mark"])(
    "at the step %s are named by erase.trees-failed (exit 4) with their request, without what the store said",
    (step) => {
      const failure = failedAt(step);

      expect(failure).toBeInstanceOf(CliError);
      expect(failure).toMatchObject({
        code: "erase.trees-failed",
        kind: "conflict",
        advice: {
          nextCommand: "agboss erase status job-1",
          details: { jobId: "job-1", executionIds: ["run-b"] },
        },
      });
      expect(failure.message).toContain("job job-1");
      expect(JSON.stringify([failure.message, failure.advice])).not.toContain("a stored text");
    },
  );

  it("offers what helps at each step: --abandon-undo and a cancel in phase 1, neither for a mark", () => {
    expect(failedAt("cancel").message).toContain("could not be cancelled or read");
    expect(failedAt("cancel").advice.hint).toBe(
      "cure what they fail on and run the same command again; --abandon-undo erases them with their undo unknown; agboss erase cancel job-1 calls the request off",
    );
    expect(failedAt("mark").message).toContain("could not be marked erased");
    expect(failedAt("mark").advice.hint).toBe(
      "cure what the lease store fails on and run the same command again: no store erases before every execution is marked, --abandon-undo included",
    );
  });

  it("an --abandon-undo that could not be added to a running request is said, never dropped", () => {
    const engine = Object.assign(new Error("open"), {
      code: "erasure.abandon-not-kept",
      jobId: "job-1",
    });
    const failure = erasureFailure(engine, []) as CliError;
    expect(failure).toMatchObject({
      code: "erase.running",
      kind: "conflict",
      advice: { nextCommand: "agboss erase status job-1", details: { jobId: "job-1" } },
    });
    expect(failure.message).toContain("the option was not kept");
  });

  it("a control plane's refusal of it names no request: none is made up", () => {
    const engine = Object.assign(new Error("open"), { code: "erasure.abandon-not-kept" });
    const failure = erasureFailure(engine, []) as CliError;
    expect(failure).toMatchObject({ code: "erase.running", kind: "conflict" });
    expect(failure.message).toContain("another instance runs this request, which is open");
    expect(JSON.stringify([failure.message, failure.advice])).not.toMatch(
      /undefined|erase status/u,
    );
  });

  it("any other failure is the engine's own", () => {
    const other = new Error("down");
    expect(erasureFailure(other, [])).toBe(other);
  });
});
