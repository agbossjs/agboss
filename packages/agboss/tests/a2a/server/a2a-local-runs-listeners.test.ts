/** #1008 AC4: one listener that throws never stops the event reaching the others. */
import { describe, expect, it } from "vitest";
import { LocalRuns } from "../../../src/a2a/server/a2a-local-runs.js";
import { StreamEventKind, type ExecutionStreamEvent } from "../../../src/run/types.js";
import { rejectingListener } from "../../stream/async-listener.js";
import type { FrameworkLog } from "../../../src/infrastructure/logger.js";

const KEY = { tenantId: "acme", taskId: "task-1" };
const STEP = { agent: "desk-agent", visit: 1, branch: "execution-1", attempt: 1 };

describe("#1008 AC4: LocalRuns' fan-out", () => {
  it("the second listener hears an event the first threw on; the throw is logged once per run, without the event", async () => {
    const warnings: { code: string; message: string; subject: unknown }[] = [];
    const log: FrameworkLog = {
      info: () => undefined,
      error: () => undefined,
      warn: (code, message, subject) => warnings.push({ code, message, subject }),
    };
    const runs = new LocalRuns(log);
    const heard: ExecutionStreamEvent[] = [];
    let emit: (event: ExecutionStreamEvent) => void = () => undefined;
    let finish = (): void => undefined;
    const settled = runs.start(KEY, (onStream) => {
      emit = onStream;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    runs.listen(KEY, () => {
      throw new Error("listener broke: SECRET-TEXT");
    });
    runs.listen(KEY, (event) => heard.push(event));

    emit({ kind: StreamEventKind.TextDelta, delta: "SECRET-TEXT", step: STEP });
    emit({ kind: StreamEventKind.TextDelta, delta: "more", step: STEP });
    finish();
    await settled;

    expect(
      heard.map((event) => (event.kind === StreamEventKind.TextDelta ? event.delta : "")),
    ).toEqual(["SECRET-TEXT", "more"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "stream.listener-failed",
      subject: { executionId: "task-1", tenantId: "acme" },
    });
    expect(JSON.stringify(warnings)).not.toContain("SECRET-TEXT");
  });

  it("#1124 AC2: an async listener that rejects is logged once, the others hear on, no unhandled rejection", async () => {
    const warnings: { code: string }[] = [];
    const log: FrameworkLog = {
      info: () => undefined,
      error: () => undefined,
      warn: (code) => warnings.push({ code }),
    };
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => void rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const runs = new LocalRuns(log);
      const heard: ExecutionStreamEvent[] = [];
      let emit: (event: ExecutionStreamEvent) => void = () => undefined;
      let finish = (): void => undefined;
      const settled = runs.start(KEY, (onStream) => {
        emit = onStream;
        return new Promise<void>((resolve) => (finish = resolve));
      });
      runs.listen(KEY, rejectingListener());
      runs.listen(KEY, (event) => heard.push(event));

      emit({ kind: StreamEventKind.TextDelta, delta: "a", step: STEP });
      emit({ kind: StreamEventKind.TextDelta, delta: "b", step: STEP });
      finish();
      await settled;
      await new Promise((resolve) => setImmediate(resolve));

      expect(heard).toHaveLength(2);
      expect(warnings).toEqual([{ code: "stream.listener-failed" }]);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });
});

describe("#1251: events a run emits before its first listener attaches", () => {
  const textOf = (events: ExecutionStreamEvent[]): string[] =>
    events.map((event) => (event.kind === StreamEventKind.TextDelta ? event.delta : ""));

  function started() {
    const runs = new LocalRuns();
    let emit: (event: ExecutionStreamEvent) => void = () => undefined;
    let finish = (): void => undefined;
    const settled = runs.start(KEY, (onStream) => {
      emit = onStream;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    return {
      runs,
      emit: (event: ExecutionStreamEvent) => {
        emit(event);
      },
      finish,
      settled,
    };
  }
  const delta = (text: string): ExecutionStreamEvent => ({
    kind: StreamEventKind.TextDelta,
    delta: text,
    step: STEP,
  });

  it("the first listener hears them in order, then the live ones; a second gets only the live ones", async () => {
    const { runs, emit, finish, settled } = started();
    emit(delta("early"));
    const first: ExecutionStreamEvent[] = [];
    const second: ExecutionStreamEvent[] = [];
    runs.listen(KEY, (event) => first.push(event));
    runs.listen(KEY, (event) => second.push(event));
    emit(delta("live"));
    finish();
    await settled;

    expect(textOf(first)).toEqual(["early", "live"]);
    expect(textOf(second)).toEqual(["live"]);
  });

  it("a listener that detaches and listens again is not replayed", async () => {
    const { runs, emit, finish, settled } = started();
    emit(delta("early"));
    const heard: ExecutionStreamEvent[] = [];
    const listener = (event: ExecutionStreamEvent): void => void heard.push(event);
    runs.listen(KEY, listener)();
    runs.listen(KEY, listener);
    finish();
    await settled;

    expect(textOf(heard)).toEqual(["early"]);
  });

  it("what piles up before any listener is bounded: past the bound nothing is replayed", async () => {
    const { runs, emit, finish, settled } = started();
    for (let index = 0; index < 5; index += 1) emit(delta("x".repeat(512 * 1024)));
    const heard: ExecutionStreamEvent[] = [];
    runs.listen(KEY, (event) => heard.push(event));
    finish();
    await settled;

    expect(heard).toEqual([]);
  });
});
