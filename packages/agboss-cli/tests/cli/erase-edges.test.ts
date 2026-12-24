/** #1471 — a refusal of the erasure engine as `agboss erase` tells it: its own code and exit, ids and never a stored text. */
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { erasureFailure } from "../../src/erase-edges.js";

describe("#1471: the executions an erasure failed at", () => {
  it("are named by erase.trees-failed (exit 4), without what the store said", () => {
    const engine = Object.assign(new Error("1 execution(s) failed (run-b) — a stored text"), {
      code: "erasure.trees-failed",
      executionIds: ["run-b"],
    });

    const failure = erasureFailure(engine, "--tenant acme --owner u-1");

    expect(failure).toBeInstanceOf(CliError);
    expect(failure).toMatchObject({
      code: "erase.trees-failed",
      kind: "conflict",
      advice: { details: { executionIds: ["run-b"] } },
    });
    expect((failure as CliError).message).not.toContain("a stored text");
  });

  it("any other failure is the engine's own", () => {
    const other = new Error("down");
    expect(erasureFailure(other, "")).toBe(other);
  });
});
