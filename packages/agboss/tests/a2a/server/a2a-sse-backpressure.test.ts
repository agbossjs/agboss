/**
 * #1008 AC1: a reader that stops reading never makes the server buffer without bound and never
 * slows the run. Over a real socket on 127.0.0.1 a client pauses its response while the run streams
 * 20 MB of text: what the server holds stays small, the run finishes at once, the subscriber is
 * dropped at its bound and ended cleanly; `drain` is awaited; a reader that never drains is cut on
 * the application's clock; a hang-up mid-stream cancels nothing.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { StreamEnd, taskStream } from "../../../src/a2a/server/a2a-stream.js";
import { SSE_DRAIN_TIMEOUT, writeSse } from "../../../src/a2a/server/a2a-sse-write.js";
import { SUBSCRIBER_MAX_BYTES } from "../../../src/a2a/server/a2a-subscriber-queue.js";
import { taskChanged } from "../../../src/a2a/tasks/task-changes.js";
import { A2ATaskState } from "../../../src/infrastructure/a2a-task.repository.js";
import { LocalRuns } from "../../../src/a2a/server/a2a-local-runs.js";
import { InMemoryA2ATaskRepository } from "../../../src/infrastructure/in-memory-a2a-task.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { StreamEventKind, type StreamStep } from "../../../src/run/types.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { NINE, savedTask, scriptOf, unitParts, WORKING } from "./support/unit-parts.js";
import { sseClient, sseServer } from "./support/sse-socket.js";

const STEP: StreamStep = { agent: "desk-agent", visit: 1, branch: "execution-1", attempt: 1 };
const CHUNK = "x".repeat(256 * 1024);
const CHUNKS = 400;

async function streamed() {
  const tasks = new InMemoryA2ATaskRepository(new InMemoryDatabase());
  const task = await savedTask(tasks, { skill: "unit-workflow-start" }, WORKING);
  const script = scriptOf();
  const runs = new LocalRuns();
  const parts = unitParts(script, tasks, { runs });
  const clock = new VirtualClock();
  const events = (signal: AbortSignal) =>
    taskStream(parts, task, { end: StreamEnd.Terminal, signal });
  const server = await sseServer(events, clock);
  return { task, tasks, script, runs, clock, server };
}

describe("#1008 AC1: a slow reader", () => {
  it("memory stays bounded, the run is never slowed, the subscriber ends cleanly at its bound", async () => {
    const { task, script, runs, server } = await streamed();
    let finish = (): void => undefined;
    let emit: Parameters<Parameters<LocalRuns["start"]>[1]>[0] = () => undefined;
    const settled = runs.start(task, (onStream) => {
      emit = onStream;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    const client = await sseClient(server.port);
    client.pause();
    await nextTurn();
    let heldMost = 0;
    for (let index = 0; index < CHUNKS; index += 1) {
      emit({ kind: StreamEventKind.TextDelta, delta: CHUNK, step: STEP });
      await nextTurn();
      heldMost = Math.max(heldMost, server.response()?.writableLength ?? 0);
    }
    finish();
    await settled; // the run ended although nobody read: it never waited for the reader

    expect(heldMost).toBeLessThan(1024 * 1024);
    let received = 0;
    client.on("data", (chunk: Buffer) => {
      received += chunk.length;
    });
    const ended = new Promise<void>((resolve) => client.once("end", resolve));
    client.resume();
    await ended;
    await server.answered();

    // the pile-up of the paused reader was bounded in the subscriber's own queue, then dropped
    const dropped = script.warnings.filter((line) => line.startsWith("stream.subscriber-dropped"));
    expect(dropped).toHaveLength(1);
    expect(script.warnings.join("")).not.toContain("xxxx");
    expect(client.complete).toBe(true); // a clean close of the chunked body, not a reset
    expect(received).toBeLessThan(CHUNKS * CHUNK.length);
    expect(received).toBeGreaterThan(0);
    expect(SUBSCRIBER_MAX_BYTES).toBe(1024 * 1024);
    await server.close();
  });

  it("#1140: one delta of 3 MiB reaches a reader that is keeping up whole; nobody is dropped", async () => {
    const { task, tasks, script, runs, server } = await streamed();
    let finish = (): void => undefined;
    let emit: Parameters<Parameters<LocalRuns["start"]>[1]>[0] = () => undefined;
    const settled = runs.start(task, (onStream) => {
      emit = onStream;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    const client = await sseClient(server.port);
    const parts: Buffer[] = [];
    let bytes = 0;
    let arrivedAll = (): void => undefined;
    const allArrived = new Promise<void>((resolve) => (arrivedAll = resolve));
    client.on("data", (chunk: Buffer) => {
      parts.push(chunk);
      bytes += chunk.length;
      if (bytes >= 6 * 1024 * 1024) arrivedAll();
    });
    await nextTurn();

    emit({ kind: StreamEventKind.TextDelta, delta: "é".repeat(3 * 1024 * 1024), step: STEP });
    await nextTurn();
    finish();
    await settled;
    const ended = new Promise<void>((resolve) => client.once("end", resolve));
    await allArrived; // the reader keeps up: all of it arrives, waited for on its `data` events
    // the task completes: the stream ends there
    await tasks.compareAndSetStatus(
      task,
      task.version,
      {
        state: A2ATaskState.Completed,
        pendingPauses: [],
        finish: "unit-workflow-finish",
        output: { text: "x" },
      },
      NINE,
    );
    taskChanged(task);
    await ended;
    await server.answered();

    expect(script.warnings.filter((line) => line.startsWith("stream.subscriber-dropped"))).toEqual(
      [],
    );
    expect(Buffer.concat(parts).toString("utf8").split("é").length - 1).toBe(3 * 1024 * 1024);
    await server.close();
  }, 30_000); // 6 MiB over a socket: on a loaded machine the default 5 s is not a margin

  it("a hang-up mid-stream ends the writer and its listener, and the run goes on to its end", async () => {
    const { task, runs, server } = await streamed();
    let finish = (): void => undefined;
    let isRunning = true;
    const settled = runs.start(task, () => new Promise<void>((resolve) => (finish = resolve)));
    void settled.then(() => {
      isRunning = false;
    });
    const client = await sseClient(server.port);
    await nextTurn();

    client.destroy();
    await server.answered();
    await nextTurn();

    expect(isRunning).toBe(true); // the hang-up cancelled nothing
    finish();
    await settled;
    expect(isRunning).toBe(false);
    await server.close();
  });
});

describe("#1008: drain", () => {
  it("a write the socket did not take waits for drain, and is released when the reader reads", async () => {
    const { server } = await streamed();
    const client = await sseClient(server.port);
    client.pause();
    const res = server.response();
    if (res === undefined) throw new Error("no response");
    let isSettled = false;

    const written = writeSse(res, "x".repeat(32 * 1024 * 1024), new VirtualClock()).then((ok) => {
      isSettled = true;
      return ok;
    });
    await nextTurn();
    await nextTurn();
    expect(isSettled).toBe(false);

    client.resume();
    expect(await written).toBe(true);
    client.destroy();
    await server.close();
  });

  it("#1232: non-ASCII frames to a reader that pushes back and then reads are all written and all arrive (Node 24 lost `drain` after a string write)", async () => {
    const { server } = await streamed();
    const client = await sseClient(server.port);
    const arrived: Buffer[] = [];
    client.on("data", (chunk: Buffer) => {
      arrived.push(chunk);
    });
    client.pause();
    const res = server.response();
    if (res === undefined) throw new Error("no response");
    const frame = `data: ${JSON.stringify({ text: "é".repeat(2000) })}\n\n`;
    const frames = 200;

    const all = (async () => {
      for (let index = 0; index < frames; index += 1) {
        if (!(await writeSse(res, frame, new VirtualClock()))) return false;
      }
      return true;
    })();
    await nextTurn();
    await nextTurn();
    client.resume(); // the reader pushed back; now it reads at full speed

    expect(await all).toBe(true);
    const ended = new Promise<void>((resolve) => client.once("end", resolve));
    res.end();
    await ended;
    expect(Buffer.concat(arrived).toString("utf8").split("é").length - 1).toBe(frames * 2000);
    await server.close();
  }, 15_000);

  it("a reader that never drains is cut after the drain timeout on the app's clock", async () => {
    const { server, clock } = await streamed();
    const client = await sseClient(server.port);
    client.pause();
    const res = server.response();
    if (res === undefined) throw new Error("no response");

    const written = writeSse(res, "x".repeat(32 * 1024 * 1024), clock);
    await nextTurn();
    await clock.advance(SSE_DRAIN_TIMEOUT);

    expect(await written).toBe(false);
    expect(res.destroyed).toBe(true);
    client.destroy();
    await server.close();
  });
});
