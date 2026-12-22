import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { Clock } from "../../src/infrastructure/clock.js";
import { watchExecutionOf } from "../../src/application/instance-watch.js";
import { executionSseResponse, writeExecutionSse } from "../../src/http/execution-sse.js";
import { capped, delta, deltas, TREE } from "../../src/testing/contracts/execution-stream-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import type { AnyTenantApp } from "../../src/app/types.js";
import type { ExecutionTimelineEvent } from "../../src/infrastructure/execution-stream.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const ROOMY = capped(1000);
const ROOT = TREE.rootExecutionId;

/** An application that has only what the stream reads: its stores and its clock, the execution of `owner-1`. */
function world(isKnown = true) {
  const database = new InMemoryDatabase();
  const streams = new InMemoryExecutionStreamRepository(database);
  const clock = new VirtualClock();
  const records = asFixture<Parameters<typeof watchExecutionOf>[0]["records"]>({
    findByTenantIdAndRunId: () =>
      Promise.resolve(isKnown ? { workflow: "desk-workflow", threadId: "thread-1" } : undefined),
    threadOwner: () => Promise.resolve({ owner: "owner-1" }),
  });
  const app = asFixture<AnyTenantApp>({
    watchExecution: watchExecutionOf({ executionStreams: streams, records, clock }),
    resolve: (token: unknown) => {
      if (token !== Clock) throw new Error("only the clock is resolved here");
      return clock;
    },
  });
  return { database, streams, clock, app };
}

/** A response that writes to a list, and takes what it is given unless it is told to stall. */
function fakeResponse(options: { readonly isStalled?: boolean } = {}) {
  const written: string[] = [];
  const state = { status: 0, headers: {} as Record<string, string>, isEnded: false };
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead(status: number, headers: Record<string, string>) {
      state.status = status;
      state.headers = headers;
    },
    write(chunk: Buffer | string) {
      written.push(chunk.toString());
      return options.isStalled !== true;
    },
    end(body?: string) {
      if (body !== undefined) written.push(body);
      res.writableEnded = true;
      state.isEnded = true;
    },
    destroy() {
      res.destroyed = true;
      res.emit("close");
    },
  });
  return { res: asFixture<ServerResponse>(res), written, state, raw: res };
}

const requestOf = (lastEventId?: string) =>
  asFixture<IncomingMessage>({
    headers: lastEventId === undefined ? {} : { "last-event-id": lastEventId },
  });

/** Lets the work already started run to where it waits (a few turns of the real event loop). */
const tick = async (): Promise<void> => {
  for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe("execution SSE (#1613)", () => {
  it("AC3: a stream is text/event-stream with a retry hint, an id, an event name and the event as data per frame, and ends with the tree", async () => {
    const { app, streams } = world();
    await streams.appendBatch(TREE, deltas(TREE, 2), { ...ROOMY, isTerminal: true });
    const { res, written, state } = fakeResponse();

    await writeExecutionSse(app, ROOT, requestOf(), res, {
      tenantId: "default",
      ownerId: "owner-1",
    });

    expect(state.status).toBe(200);
    expect(state.headers).toMatchObject({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    });
    expect(written[0]).toBe("retry: 1000\n\n");
    expect(written[1]).toMatch(/^id: 1\nevent: text-delta\ndata: \{.*"sequence":1.*\}\n\n$/u);
    expect(written[2]).toMatch(/^id: 2\nevent: text-delta\n/u);
    expect(state.isEnded).toBe(true);
  });

  it("AC3: Last-Event-ID resumes after that event, and the default view is the client's: no operator frame", async () => {
    const { app, streams } = world();
    await streams.appendBatch(
      TREE,
      [
        ...deltas(TREE, 4),
        {
          ...delta(TREE, "x"),
          event: asFixture<ExecutionTimelineEvent>({
            kind: "lease-takeover",
            holderInstanceId: "pod-b",
          }),
        },
        delta(TREE, "after"),
      ],
      { ...ROOMY, isTerminal: true },
    );
    const { res, written } = fakeResponse();

    await writeExecutionSse(app, ROOT, requestOf("4"), res, { ownerId: "owner-1" });

    const frames = written.join("");
    expect(frames).toContain("id: 6\n");
    expect(frames).not.toContain("id: 4\n");
    expect(frames).not.toContain("id: 5\n");
    expect(frames).not.toContain("pod-b");
  });

  it("AC3: the explicit afterSequence of the options wins over Last-Event-ID", async () => {
    const { app, streams } = world();
    await streams.appendBatch(TREE, deltas(TREE, 4), { ...ROOMY, isTerminal: true });
    const { res, written } = fakeResponse();

    await writeExecutionSse(app, ROOT, requestOf("1"), res, {
      afterSequence: 3,
      ownerId: "owner-1",
    });

    expect(written.join("")).toContain("id: 4\n");
    expect(written.join("")).not.toContain("id: 3\n");
  });

  it("AC3: a cursor older than the ring buffer is a cursor-expired frame before the events", async () => {
    const { app, streams } = world();
    await streams.appendBatch(TREE, deltas(TREE, 100), capped(50, { isTerminal: true }));
    const { res, written } = fakeResponse();

    await writeExecutionSse(app, ROOT, requestOf("30"), res, { ownerId: "owner-1" });

    expect(written[1]).toMatch(
      /^id: 50\nevent: cursor-expired\ndata: .*"firstAvailableSequence":51/u,
    );
    expect(written[2]).toMatch(/^id: 51\n/u);
  });

  it("AC3: an idle stream says : keep-alive every 15 s on the clock", async () => {
    const { app, streams, clock } = world();
    await streams.appendBatch(TREE, deltas(TREE, 1), ROOMY);
    const { res, written } = fakeResponse();
    const serving = writeExecutionSse(app, ROOT, requestOf(), res, { ownerId: "owner-1" });
    await tick();
    expect(written.join("")).not.toContain("keep-alive");

    await clock.advance(seconds(15));
    await tick();
    await clock.advance(seconds(15));
    await tick();

    expect(written.filter((frame) => frame === ": keep-alive\n\n")).toHaveLength(2);
    await streams.appendBatch(TREE, [], { ...ROOMY, isTerminal: true });
    await serving;
  });

  it("AC3: a reader that takes nothing for 60 s is cut: the socket is destroyed and the stream ends without waiting for it", async () => {
    const { app, streams, clock } = world();
    await streams.appendBatch(TREE, deltas(TREE, 3), ROOMY);
    const { res, raw } = fakeResponse({ isStalled: true });
    const serving = writeExecutionSse(app, ROOT, requestOf(), res, { ownerId: "owner-1" });
    await tick();

    await clock.advance(seconds(60));

    await serving;
    expect(raw.destroyed).toBe(true);
  });

  it("AC3: an unknown execution is 404, another owner's 403, a bad Last-Event-ID 400: before the first byte of a stream", async () => {
    const unknown = world(false);
    const mine = world();
    await mine.streams.appendBatch(TREE, deltas(TREE, 1), ROOMY);
    const gone = fakeResponse();
    const other = fakeResponse();
    const bad = fakeResponse();

    await writeExecutionSse(unknown.app, ROOT, requestOf(), gone.res, {});
    await writeExecutionSse(mine.app, ROOT, requestOf(), other.res, { ownerId: "owner-2" });
    await writeExecutionSse(mine.app, ROOT, requestOf("4x"), bad.res, { ownerId: "owner-1" });

    expect(gone.state.status).toBe(404);
    expect(gone.written.join("")).toBe('{"code":"execution.unknown-execution"}');
    expect(other.state.status).toBe(403);
    expect(other.written.join("")).toBe('{"code":"execution.thread-owner-mismatch"}');
    expect(bad.state.status).toBe(400);
    expect(bad.written.join("")).not.toContain("retry");
  });

  it("AC3: an erased tree is 410 Gone with its code; erased while it streams, an error frame ends it", async () => {
    const before = world();
    await before.streams.appendBatch(TREE, deltas(TREE, 1), ROOMY);
    before.database.treeFences.set(treeKeyOf(TREE.tenantId, ROOT), asFixture({ erasedAt: 1 }));
    const refused = fakeResponse();
    await writeExecutionSse(before.app, ROOT, requestOf(), refused.res, { ownerId: "owner-1" });

    const during = world();
    await during.streams.appendBatch(TREE, deltas(TREE, 1), ROOMY);
    const streaming = fakeResponse();
    const serving = writeExecutionSse(during.app, ROOT, requestOf(), streaming.res, {
      ownerId: "owner-1",
    });
    await tick();
    during.database.treeFences.set(treeKeyOf(TREE.tenantId, ROOT), asFixture({ erasedAt: 1 }));
    await during.streams.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: TREE.tenantId },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    await serving;

    expect(refused.state.status).toBe(410);
    expect(refused.written.join("")).toBe('{"code":"execution.erased"}');
    expect(streaming.state.status).toBe(200);
    expect(streaming.written.at(-1)).toBe('event: error\ndata: {"code":"execution.erased"}\n\n');
    expect(streaming.state.isEnded).toBe(true);
  });

  it("AC3: the Fetch Response carries the same frames and the same refusals", async () => {
    const { app, streams } = world();
    await streams.appendBatch(TREE, deltas(TREE, 3), { ...ROOMY, isTerminal: true });

    const response = await executionSseResponse(
      app,
      ROOT,
      new Request("http://localhost/stream", { headers: { "last-event-id": "1" } }),
      { ownerId: "owner-1" },
    );
    const refused = await executionSseResponse(
      world(false).app,
      ROOT,
      new Request("http://localhost/x"),
    );
    const bad = await executionSseResponse(
      app,
      ROOT,
      new Request("http://localhost/x", { headers: { "last-event-id": "-1" } }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const text = await response.text();
    expect(text.startsWith("retry: 1000\n\n")).toBe(true);
    expect(text).toContain("id: 2\nevent: text-delta");
    expect(text).not.toContain("id: 1\n");
    expect(refused.status).toBe(404);
    expect(bad.status).toBe(400);
  });

  it("AC3: cancelling the Fetch body closes the watch", async () => {
    const { app, streams, database } = world();
    await streams.appendBatch(TREE, deltas(TREE, 1), ROOMY);
    const response = await executionSseResponse(app, ROOT, new Request("http://localhost/x"), {
      ownerId: "owner-1",
    });
    const reader = response.body?.getReader();
    await reader?.read();
    await reader?.read();
    expect(database.executionStreamWatchers.size).toBe(1);

    await reader?.cancel();

    expect(database.executionStreamWatchers.size).toBe(0);
  });
});
