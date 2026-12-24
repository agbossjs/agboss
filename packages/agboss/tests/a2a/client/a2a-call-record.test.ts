/**
 * #1586 — the calls of an `A2AClient` recorded with the step that made them: which method leaves which record (its
 * input as the replay's cassette keys it, its task id and key), the answer settled or the failure, nothing for a hand-over,
 * a limit or a cancel, nothing outside a step. That the real client's methods are the wrapped ones is proved by the
 * kept execution of tests/eval/shadow/shadow-a2a-actions.test.ts, whose router calls a real client.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordA2ACalls } from "../../../src/a2a/client/a2a-call-record.js";
import { a2aClientServicesOf } from "../../../src/a2a/client/a2a-client-services.js";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../../src/app/dry-run-scope.js";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { Text } from "../../../src/dto/index.js";
import { A2AError } from "../../../src/core/error-families/remote-errors.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { currentFrame } from "../../../src/flow/context/frame.js";
import { A2ACallOperation, A2ACallStatus } from "../../../src/flow/runtime/a2a-calls.js";

vi.mock("../../../src/a2a/client/a2a-client-services.js", () => ({
  a2aClientServicesOf: vi.fn(),
  storedFileReaderOf: vi.fn(),
}));
vi.mock("../../../src/flow/context/frame.js", () => ({ currentFrame: vi.fn() }));

const NOW = new Date("2026-12-17T10:00:00.000Z");
const LATER = new Date("2026-12-17T10:00:02.000Z");
const STEP = { nodeId: "router", component: { name: "router", kind: "router" } };

/** A stand-in client: every recorded method answers or fails as the test says. */
class StandIn {
  next: () => Promise<unknown> = () => Promise.resolve({ ok: true });
  execute(_input: unknown, _call?: unknown): Promise<unknown> {
    return this.next();
  }
  send(_message: unknown, _call?: unknown): Promise<unknown> {
    return this.next();
  }
  reply(_taskId: string, _answer: unknown, _call?: unknown): Promise<unknown> {
    return this.next();
  }
  getTask(_taskId: string): Promise<unknown> {
    return this.next();
  }
  cancel(_taskId: string): Promise<unknown> {
    return this.next();
  }
  agentCard(): Promise<unknown> {
    return this.next();
  }
}
recordA2ACalls(StandIn);

const records: Record<string, unknown>[] = [];

function inStep(recorder = true): void {
  // a call asks the time twice: when it starts and when it ends
  let asked = 0;
  vi.mocked(a2aClientServicesOf).mockReturnValue({
    clock: { now: () => (asked++ % 2 === 0 ? NOW : LATER) },
  } as never);
  vi.mocked(currentFrame).mockReturnValue({
    execution: { tenant: { application: "app" } },
    step: STEP,
    services: recorder
      ? { recordA2ACall: (record: Record<string, unknown>) => records.push(record) }
      : {},
  } as never);
}

beforeEach(() => {
  vi.resetAllMocks();
  records.length = 0;
});

describe("#1586: which call leaves which record", () => {
  it("each of the six methods, with the input the replay's cassette keys it by", async () => {
    inStep();
    const client = new StandIn();

    await client.execute({ q: 1 }, { key: "run" });
    await client.send({ text: "hi" }, { key: "ask", contextId: "c-1" });
    await client.reply("t-1", { text: "yes" }, { key: "again" });
    await client.getTask("t-2");
    await client.cancel("t-3");
    await client.agentCard();

    const fact = (record: Record<string, unknown>) =>
      [record.operation, record.input, record.taskId, record.key] as const;
    expect(records.map(fact)).toEqual([
      [A2ACallOperation.Execute, { q: 1 }, undefined, "run"],
      [A2ACallOperation.Send, { text: "hi" }, undefined, "ask"],
      [A2ACallOperation.Reply, { taskId: "t-1", answer: { text: "yes" } }, "t-1", "again"],
      [A2ACallOperation.GetTask, { taskId: "t-2" }, "t-2", undefined],
      [A2ACallOperation.Cancel, { taskId: "t-3" }, "t-3", undefined],
      [A2ACallOperation.AgentCard, {}, undefined, undefined],
    ]);
    expect(records.map((record) => record.contextId)).toEqual([
      undefined,
      "c-1",
      ...Array<undefined>(4).fill(undefined),
    ]);
    for (const record of records)
      expect(record).toMatchObject({
        agent: "StandIn",
        status: A2ACallStatus.Succeeded,
        output: { ok: true },
        step: { nodeId: "router" },
        startedAt: NOW.toISOString(),
        endedAt: LATER.toISOString(),
      });
  });

  it("a record has no taskId or key it was not given, and no error when it succeeded", async () => {
    inStep();

    await new StandIn().execute({ q: 1 });

    const [record] = records;
    expect(record && "taskId" in record).toBe(false);
    expect(record && "key" in record).toBe(false);
    expect(record && "contextId" in record).toBe(false);
    expect(record && "error" in record).toBe(false);
  });
});

describe("#1586: how a call ends", () => {
  it("a failure is a failed record with the error's code and no output, and is thrown on", async () => {
    inStep();
    const client = new StandIn();
    client.next = () => Promise.reject(new A2AError.TaskFailed({ message: "no depot" } as never));

    await expect(client.execute({ q: 1 })).rejects.toBeInstanceOf(A2AError.TaskFailed);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      status: A2ACallStatus.Failed,
      error: { code: expect.stringContaining("a2a") },
    });
    expect(records[0] && "output" in records[0]).toBe(false);
  });

  it.each([
    ["a lost lease", () => new ExecutionLeaseLostError({ message: "lost" } as never)],
    ["a cancel", () => new ExecutionCancelledError({ message: "cancelled" })],
    [
      "a limit",
      () =>
        new LimitError.Agent({
          key: "k",
          limit: 1,
          actual: 2,
          path: [],
          spentUsd: 0 as never,
          usage: [],
        }),
    ],
  ])(
    "%s is no failure of the agent: nothing is recorded, the error is thrown on",
    async (_name, make) => {
      inStep();
      const client = new StandIn();
      const error = make();
      client.next = () => Promise.reject(error);

      await expect(client.send({ text: "hi" })).rejects.toBe(error);

      expect(records).toEqual([]);
    },
  );

  it("an application with no A2A client services is timed by the system clock", async () => {
    inStep();
    vi.mocked(a2aClientServicesOf).mockReturnValue(undefined);
    const before = Date.now();

    await new StandIn().execute({ q: 1 });

    const [record] = records;
    const started = Date.parse(String(record?.startedAt));
    const ended = Date.parse(String(record?.endedAt));
    expect(started).toBeGreaterThanOrEqual(before);
    expect(ended).toBeGreaterThanOrEqual(started);
    expect(ended).toBeLessThanOrEqual(Date.now());
  });

  it("a client that lacks a method gets none: only the methods it has are recorded", async () => {
    inStep();
    class Partial {
      execute(): Promise<unknown> {
        return Promise.resolve("ran");
      }
    }
    recordA2ACalls(Partial);

    await expect(new Partial().execute()).resolves.toBe("ran");

    expect(records).toHaveLength(1);
    expect(Object.keys(Object.getOwnPropertyDescriptors(Partial.prototype)).sort()).toEqual([
      "constructor",
      "execute",
    ]);
  });

  it("outside a step, or where the step keeps no calls, the call just runs", async () => {
    const client = new StandIn();

    vi.mocked(currentFrame).mockReturnValue(undefined);
    await expect(client.getTask("t")).resolves.toEqual({ ok: true });
    inStep(false);
    await expect(client.getTask("t")).resolves.toEqual({ ok: true });

    expect(records).toEqual([]);
  });
});

class AnswerDto {
  @Text({ prompt: "the answer" })
  answer!: string;
}

/** A typed client: its contract names the output a dry run answers `execute` with (#1708). */
class Typed extends StandIn {
  contract: { readonly output?: unknown } | undefined = { output: AnswerDto };
}

describe("#1708: a typed execute in a dry run is answered, not made, and never recorded", () => {
  const dryRun = (options: Parameters<typeof resolvedDryRun>[0] = {}) =>
    new DryRunScope({}, resolvedDryRun(options), undefined, () => NOW);

  /** A client whose real call is a spy: a call that reaches it was made. */
  const spied = (client: StandIn) => {
    const made = vi.fn(() => Promise.resolve({ answer: "real" }));
    client.next = made;
    return made;
  };

  it("answers execute from the contract's output, calls nothing and records nothing", async () => {
    inStep();
    const client = new Typed();
    const made = spied(client);

    const answered = await inDryRun(dryRun(), () => client.execute({ q: 1 }));

    expect(answered).toMatchObject({ answer: expect.any(String) as unknown });
    expect(answered).not.toEqual({ answer: "real" });
    expect(made).not.toHaveBeenCalled();
    expect(records).toEqual([]);
  });

  it("a mock answers it first, and still nothing is called or recorded", async () => {
    inStep();
    const client = new Typed();
    const made = spied(client);

    const answered = await inDryRun(dryRun({ mocks: { a2a: { Typed: { answer: "mock" } } } }), () =>
      client.execute({ q: 1 }),
    );

    expect(answered).toEqual({ answer: "mock" });
    expect(made).not.toHaveBeenCalled();
    expect(records).toEqual([]);
  });

  it("any other method of the client is made and recorded as ever", async () => {
    inStep();
    const client = new Typed();
    const made = spied(client);

    const answered = await inDryRun(dryRun(), () => client.send({ text: "hi" }));

    expect(answered).toEqual({ answer: "real" });
    expect(made).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ operation: A2ACallOperation.Send });
  });

  it("execute outside a dry run is made and recorded", async () => {
    inStep();
    const client = new Typed();
    const made = spied(client);

    const answered = await client.execute({ q: 1 });

    expect(answered).toEqual({ answer: "real" });
    expect(made).toHaveBeenCalledTimes(1);
    expect(records).toMatchObject([{ operation: A2ACallOperation.Execute }]);
  });

  it("a client with no contract, or a contract with no output, is made and recorded", async () => {
    inStep();
    for (const contract of [undefined, {}]) {
      records.length = 0;
      const client = new Typed();
      client.contract = contract;
      const made = spied(client);

      const answered = await inDryRun(dryRun(), () => client.execute({ q: 1 }));

      expect(answered).toEqual({ answer: "real" });
      expect(made).toHaveBeenCalledTimes(1);
      expect(records).toHaveLength(1);
    }
  });

  it("under onUnstubbedWrite fail the call is not answered: it is made where it would reach the wire", async () => {
    inStep();
    const client = new Typed();
    const made = spied(client);

    const answered = await inDryRun(dryRun({ onUnstubbedWrite: "fail" }), () =>
      client.execute({ q: 1 }),
    );

    expect(answered).toEqual({ answer: "real" });
    expect(made).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(1);
  });
});
