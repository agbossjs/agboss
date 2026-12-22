/**
 * #1613 AC1: one execution tree on several instances — its root on instance A, its child (`ChildPlacement.AnyWorker`) on
 * instance B — is one stream, read from instance C from any cursor: gapless, in order, ending with the root's end, with the text
 * of the child (masked by its chain) recorded by the instance that ran it.
 */
import { describe, expect } from "vitest";
import { ChildExecutionQueueRepository } from "../../src/index.js";
import { streamWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { SequencedExecutionEvent } from "../../src/infrastructure/execution-stream.repository.js";
import { execute } from "../helpers/flow.js";
import { ChainFarAgent, ChainFarRootStart, EMAIL } from "../pii/chain.fixture.js";
import { StreamedChainApplication } from "./cross-instance.fixture.js";

const test = testWith(StreamedChainApplication, { instances: 3 });

/** `a` never claims a queued child: only another instance runs it. */
function neverClaims(a: TestApp): void {
  const queue = a.resolve(ChildExecutionQueueRepository);
  queue.claimFirstByStatusQueuedOrderByDepthDesc = () => Promise.resolve(undefined);
}

const readAll = async (
  app: TestApp,
  executionId: string,
  afterSequence = 0,
): Promise<SequencedExecutionEvent[]> => {
  const events: SequencedExecutionEvent[] = [];
  for await (const event of app.watchExecution(executionId, { afterSequence, follow: false }))
    events.push(event);
  return events;
};

describe("#1613 AC1: a tree on several instances is one stream", () => {
  test("AC1: root on A, its AnyWorker child on B: C reads one gapless stream, resumable from any cursor", async ({
    apps,
    mockModel,
  }) => {
    const [a, b, c] = apps;
    if (a === undefined || b === undefined || c === undefined) throw new Error("three instances");
    await Promise.all([a.ready(), b.ready(), c.ready()]);
    neverClaims(a);
    neverClaims(c);
    mockModel(ChainFarAgent).thenReturn(
      streamWith(["Mail da", "na@ac", "me.com ", "now. ", "Bye."]),
    );

    const result = await execute(a, ChainFarRootStart, { text: "ticket for dana@acme.com" });

    const seen = await readAll(c, result.executionId);
    expect(seen.map((event) => event.sequence)).toEqual(seen.map((_, at) => at + 1));
    expect(seen[0]?.event.kind).toBe("execution-started");
    expect(seen.at(-1)).toMatchObject({
      executionId: result.executionId,
      event: { kind: "execution-ended", status: "finished" },
    });
    // the child's own events and its text, written by the instance that ran it, are in the same stream
    const childEvents = seen.filter((event) => event.executionId !== result.executionId);
    expect(childEvents.map((event) => event.event.kind)).toEqual(
      expect.arrayContaining([
        "execution-started",
        "step-started",
        "text-delta",
        "execution-ended",
      ]),
    );
    expect(JSON.stringify(seen)).not.toContain(EMAIL);
    expect(JSON.stringify(seen)).not.toContain("dana");
    // a reader that reconnects from any cursor gets exactly the events after it, on another instance
    for (const cursor of [1, 3, seen.length - 1]) {
      const rest = await readAll(b, result.executionId, cursor);
      expect(rest).toEqual(seen.slice(cursor));
    }
    // the client view of the same stream: the chat-safe events only
    const client: string[] = [];
    for await (const event of a.watchExecution(result.executionId, {
      follow: false,
      view: "client",
    }))
      client.push(event.event.kind);
    expect(client).not.toContain("step-started");
    expect(client).toContain("text-delta");
  });
});
