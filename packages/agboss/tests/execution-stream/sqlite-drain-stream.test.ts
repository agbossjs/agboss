/**
 * #1613 AC1 (multi-instance, on one SQLite file): pod A drains on SIGTERM (`app.close()`), the step its tree was in is
 * handed over, another instance finishes the tree, and a subscriber that follows from a third instance — and one that
 * reconnects from a cursor on yet another — sees one gapless stream, ending with the root's end.
 */
import { beforeEach, describe, expect } from "vitest";
import { ApplicationStoppingError, ExecutionStatus } from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { SequencedExecutionEvent } from "../../src/infrastructure/execution-stream.repository.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  Clerk,
  Hold,
  OrderWorkflowStart,
  ReceiptDto,
  resetRecovery,
  seen,
  Step,
  ends,
  levers,
} from "../infrastructure/fixtures/recovery.workflow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { SqliteDrainStreamApplication } from "./sqlite-drain-stream.application.js";

sqliteFilePerTest();
const test = testWith(SqliteDrainStreamApplication, { storage: "listed", instances: 3 });

beforeEach(resetRecovery);

const threeOf = (apps: readonly TestApp[]): [TestApp, TestApp, TestApp] => {
  const [a, b, c] = apps;
  if (a === undefined || b === undefined || c === undefined) throw new Error("three instances");
  return [a, b, c];
};

const rootOfTheTree = (): string => {
  const root = seen.leases[0]?.rootExecutionId;
  if (root === undefined) throw new Error("the tree took no lease");
  return root;
};

/** The steps the stream says ended (with the spend or without) before it said they were handed over: none may. */
const handedOverStepsEndedBefore = (stream: readonly SequencedExecutionEvent[]): string[] => {
  const handed = stream.find((event) => event.event.kind === "step-handed-over");
  if (handed?.event.kind !== "step-handed-over") return ["no hand-over"];
  const key = handed.event.step.idempotencyKey;
  return stream
    .filter((event) => event.sequence < handed.sequence)
    .flatMap(({ event }) =>
      event.kind === "step-ended" && event.step.idempotencyKey === key ? [key] : [],
    );
};

const collect = async (
  events: AsyncIterable<SequencedExecutionEvent>,
): Promise<SequencedExecutionEvent[]> => {
  const seenEvents: SequencedExecutionEvent[] = [];
  for await (const event of events) seenEvents.push(event);
  return seenEvents;
};

describe("#1613 AC1: a pod that drains and the instance that finishes its work write one stream", () => {
  test("AC1: the stream across a SIGTERM drain and a take-over is gapless, from any cursor, on any instance", async ({
    apps,
    clock,
    mockModel,
  }) => {
    const [a, b, c] = threeOf(apps);
    mockModel(Clerk).thenReturn(
      callTool(Step, { text: "one" }),
      callTool(Hold, { text: "a long job" }),
      replyWith(ReceiptDto, { text: "Done." }),
    );
    for (const app of apps) await app.ready();
    const held = new Promise<void>((resolve) => {
      levers.holdStarted = resolve;
    });
    const call = execute(a, OrderWorkflowStart, { text: "step, then hold" });
    call.catch(() => undefined);
    await held;
    const rootExecutionId = rootOfTheTree();
    const following = collect(c.watchExecution(rootExecutionId));

    // SIGTERM: the pod drains — its interrupted step is handed over, its lease released
    await a.close({ timeout: seconds(0) });
    await expect(call).rejects.toBeInstanceOf(ApplicationStoppingError);
    await clock.advance(seconds(31));
    const [finished] = await ends(1);
    await clock.advance(seconds(1));

    expect(finished?.output).toEqual({ text: "Done." });
    expect(seen.leases.map((lease) => lease.holderInstanceId)[0]).toBe("instance-1");
    expect(seen.leases.at(-1)?.holderInstanceId).not.toBe("instance-1");
    const stream = await following;
    expect(stream.map((event) => event.sequence)).toEqual(stream.map((_, at) => at + 1));
    expect(stream[0]?.event.kind).toBe("execution-started");
    expect(stream.map((event) => event.event.kind)).toContain("step-handed-over");
    expect(stream.at(-1)).toMatchObject({
      executionId: rootExecutionId,
      event: { kind: "execution-ended", status: ExecutionStatus.Finished },
    });
    expect(handedOverStepsEndedBefore(stream)).toEqual([]);
    for (const cursor of [1, 4, stream.length - 1]) {
      const rest = await collect(b.watchExecution(rootExecutionId, { afterSequence: cursor }));
      expect(rest).toEqual(stream.slice(cursor));
    }
  });
});
