/**
 * #1462: the worst case of a workflow in time, tokens and rollback as `agboss check` reads it from an assembled
 * application — an action by its timeout (its own, else the cascade's), a code router by the cascade's, an undo by
 * the undo action's timeout, a child workflow once per launch, a pause apart — and the tree of a start that adds its
 * children. The shard `assembly-bounds` mutates `describe/worst-bounds.ts`.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import {
  treeBoundsOf,
  workflowBoundsOf,
  type WorkflowBounds,
} from "../../src/describe/worst-bounds.js";
import type { WorstCase } from "../../src/flow/analyse/worst-case.js";
import { seconds } from "../../src/units/index.js";
import { CodeTimeoutApplication } from "../app/fixtures/code-timeout.application.js";
import { UndoOnceApplication } from "../app/fixtures/undo-once.workflow.js";

const own = (start: string, time: number, tokens: number, rollback = 0) => ({
  start,
  time,
  tokens,
  rollback,
  parts: [`${start}: p`],
  tokenParts: [`${start}: t`],
});

describe("#1462: workflowBoundsOf — what a workflow's starts can take, from an assembled application", () => {
  it("weighs a code router by the cascade's timeout and an action that has none of its own the same way", async () => {
    const assembled = await applicationOf(CodeTimeoutApplication);
    const bounds = workflowBoundsOf(assembled.workflows).get("code-timeout-workflow");

    expect(bounds?.own).toEqual([
      {
        start: "hung-router-workflow-start",
        time: seconds(10),
        tokens: 0,
        rollback: 0,
        parts: ["after-router-action: timeout 5 s", "hung-router: timeout 5 s"],
        tokenParts: [],
      },
      // a router's own `timeout` is read over the cascade's
      {
        start: "own-router-workflow-start",
        time: seconds(7),
        tokens: 0,
        rollback: 0,
        parts: ["after-own-router-action: timeout 5 s", "own-timeout-router: timeout 2 s"],
        tokenParts: [],
      },
    ]);
    expect(bounds?.pauses).toEqual([]);
  });

  it("weighs an undoable action's rollback by the undo action's timeout, an action by its own", async () => {
    const undo = await applicationOf(UndoOnceApplication, { withoutIdempotencyKeys: true });

    const root = workflowBoundsOf(undo.workflows)
      .get("once-root-workflow")
      ?.own.find((one) => one.start === "once-root-workflow-start");

    expect(root?.rollback).toBe(3_600_000);
    expect(root?.time).toBeGreaterThanOrEqual(3_600_000);
    expect(root?.parts).toContain("paid-booking-action: timeout 1 h");
  });
});

describe("#1462: treeBoundsOf — a start's own bounds, then each child launched", () => {
  const workflows: WorkflowBounds = new Map([
    [
      "parent-workflow",
      { own: [own("p-start", 1000, 10, 100)], pauses: ["ask-task waits up to 1 h"] },
    ],
    [
      "child-workflow",
      {
        own: [own("c-fast", 200, 5, 50), own("c-slow", 700, 3, 30)],
        pauses: ["child-task waits up to 2 h"],
      },
    ],
  ]);
  const child = (
    workflow: string,
    count: number,
    atOnce: number,
  ): WorstCase["children"][number] => ({
    from: "p",
    count,
    atOnce,
    isRecursive: false,
    worst: leaf(workflow, "c-fast"),
  });
  const leaf = (workflow: string, start: string): WorstCase =>
    ({ start, workflow, children: [] }) as never;
  const parent = (children: WorstCase["children"]): WorstCase =>
    ({ start: "p-start", workflow: "parent-workflow", children }) as never;

  it("is the start's own bounds when it launches nothing", () => {
    expect(treeBoundsOf(workflows, parent([]))).toEqual({
      start: "p-start",
      time: 1000,
      tokens: 10,
      rollback: 100,
      parts: ["p-start: p"],
      tokenParts: ["p-start: t"],
      pauses: ["ask-task waits up to 1 h"],
    });
  });

  it("adds each child the heaviest of its starts: its time in waves of atOnce, its tokens and rollback per run", () => {
    const tree = treeBoundsOf(workflows, parent([child("child-workflow", 5, 2)]));

    // 3 waves of the slow start (700), 5 runs of its tokens (5) and rollback (50)
    expect(tree).toMatchObject({
      time: 1000 + 3 * 700,
      tokens: 10 + 5 * 5,
      rollback: 100 + 5 * 50,
    });
    expect(tree.parts).toEqual(["p-start: p", "5 × child-workflow"]);
    expect(tree.tokenParts).toEqual(["p-start: t", "5 × child-workflow"]);
    expect(tree.pauses).toEqual(["ask-task waits up to 1 h", "child-task waits up to 2 h"]);
  });

  it("reads a child's own children too, and a workflow named twice once", () => {
    const grand = {
      ...leaf("child-workflow", "c-fast"),
      children: [child("child-workflow", 1, 1)],
    };
    const tree = treeBoundsOf(
      workflows,
      parent([{ ...child("child-workflow", 1, 1), worst: grand }]),
    );

    expect(tree.time).toBe(1000 + 700 + 700);
    expect(tree.pauses).toEqual(["ask-task waits up to 1 h", "child-task waits up to 2 h"]);
  });

  it("is unknown when a child workflow is not among the application's, or the start is not", () => {
    const missingChild = treeBoundsOf(workflows, parent([child("elsewhere-workflow", 1, 1)]));
    const missingStart = treeBoundsOf(workflows, { ...parent([]), start: "nowhere" });

    expect(missingChild).toMatchObject({
      time: undefined,
      tokens: undefined,
      rollback: undefined,
      parts: [],
    });
    expect(missingStart.time).toBeUndefined();
    expect(treeBoundsOf(new Map(), parent([])).pauses).toEqual([]);
  });
});
