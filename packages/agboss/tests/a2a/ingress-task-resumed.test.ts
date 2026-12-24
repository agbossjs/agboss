/**
 * #1609: an A2A task whose accept stopped between keeping its id and saving its root's row. A resend queues the root under the
 * task's id, once, whoever thaws later; a task that was answered as over never runs; a root that waits in the queue with no
 * record yet is not taken for one that never started. In-memory stores and SQLite.
 */
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { A2A_SKILLS_EXTENSION, a2aHttpListener } from "../../src/a2a/index.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { callTool, testWith, type TestApp } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import {
  ConfirmOrderTool,
  DeskClerkAgent,
  resetPauses,
  seen,
} from "../channels/fixtures/pauses.workflow.js";
import { until } from "../helpers/until.js";
import { BearerAuthenticator, resetAsked } from "./fixtures/bearer-authenticator.js";
import {
  DeskA2AExpose,
  ServedPausesApplication,
  servedPausesSqliteApplication,
} from "./fixtures/served-pauses.application.js";
import { rpc, text, userMessage, type RpcAnswer } from "./server/rpc.js";

const DESK = { [A2A_SKILLS_EXTENSION]: { skill: "desk-workflow-start" } };
const listener = { endpoint: DeskA2AExpose, authenticator: BearerAuthenticator };
const servers: Server[] = [];

beforeEach(() => {
  resetPauses();
  resetAsked();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

/** The listener of `app` on its own loopback port. */
async function serverOf(app: TestApp): Promise<string> {
  await app.ready();
  const bound: { handle?: ReturnType<typeof a2aHttpListener> } = {};
  const server = createServer((req, res) => bound.handle?.(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`;
  bound.handle = a2aHttpListener(app, { ...listener, publicUrl: url });
  return url;
}

interface WireTask {
  readonly id: string;
  readonly status: { readonly state: string };
}

const taskOf = (answer: RpcAnswer): WireTask => {
  const result = answer.body.result as { task?: WireTask } | WireTask | undefined;
  if (result === undefined) throw new Error(`no result: ${JSON.stringify(answer.body)}`);
  return "task" in result && result.task !== undefined ? result.task : (result as WireTask);
};

const stateOf = async (url: string, id: string): Promise<string> =>
  taskOf(await rpc(url, "GetTask", { id })).status.state;

const untilState = (url: string, id: string, state: string) =>
  until(async () => (await stateOf(url, id)) === state, `task ${state}`);

const sendDesk = (messageId: string) => ({
  message: userMessage(messageId, [text("confirm 7")], { metadata: DESK }),
  configuration: { returnImmediately: true },
});

const INSTANCES = [
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Ingress },
  { role: ExecutionRole.Worker },
] as const;

/** Two listeners on two ingress instances, a worker not started, and the shared stores. */
async function opened(apps: readonly TestApp[]) {
  const [first, second, worker] = apps;
  if (first === undefined || second === undefined || worker === undefined)
    throw new Error("the cases run three instances");
  const [firstUrl, secondUrl] = [await serverOf(first), await serverOf(second)];
  const queue = second.resolve(RootExecutionQueueRepository);
  const records = second.resolve(ExecutionRecordRepository);
  const rowOf = async (id: string) =>
    (await queue.findByTenantIdAndExecutionId("default", id))?.status;
  const recordOf = async (id: string) =>
    (await records.findByTenantIdAndRunId("default", id))?.status;
  return { first, second, worker, firstUrl, secondUrl, queue, rowOf, recordOf };
}

/** A call of `store` held at a gate: `reached` once it is there, `thaw()` lets it go on. */
function held<T extends object>(store: T, method: keyof T & string, where: "before" | "after") {
  const hold = { isReached: false, thaw: (): void => undefined, isOver: false };
  const gate = new Promise<void>((resolve) => {
    hold.thaw = resolve;
  });
  const original = (Reflect.get(store, method) as (...args: unknown[]) => Promise<unknown>).bind(
    store,
  );
  vi.spyOn(store as Record<string, never>, method).mockImplementationOnce(
    async (...args: unknown[]) => {
      const early = where === "after" ? await original(...args) : undefined;
      hold.isReached = true;
      await gate;
      const late = where === "before" ? await original(...args) : early;
      hold.isOver = true;
      return late;
    },
  );
  return hold;
}

const advanced = async (clock: { advance: (by: never) => Promise<void> }, looks: number) => {
  for (let look = 0; look < looks; look += 1) await clock.advance(seconds(31) as never);
};

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609 gap 3: an accept that stops between the task's id and its root's row (${storage})`, () => {
    const test = () =>
      testWith(storage === "memory" ? ServedPausesApplication : servedPausesSqliteApplication(), {
        storage: "listed",
        instances: INSTANCES,
        allowNetwork: ["127.0.0.1"],
      });

    test()(
      "a resend to another instance queues the root, which runs once; the first accept, thawed, adds nothing",
      async ({ apps, clock, mockModel }) => {
        mockModel(DeskClerkAgent).thenReturn(callTool(ConfirmOrderTool, { orderId: "7" }));
        const { first, worker, firstUrl, secondUrl, queue, rowOf } = await opened(apps);
        // the id is kept, nothing else of the root is written: what a crash there leaves
        const accept = held(first.resolve(ExecutionRecordRepository), "createThread", "before");
        const task = taskOf(await rpc(firstUrl, "SendMessage", sendDesk("m-1")));
        await until(() => accept.isReached, "the first accept is held");
        expect(await rowOf(task.id)).toBeUndefined();

        const again = taskOf(await rpc(secondUrl, "SendMessage", sendDesk("m-1")));

        expect(again.id).toBe(task.id);
        await until(
          async () => (await rowOf(task.id)) === ExecutionRecordStatus.Queued,
          "the root is queued",
        );
        accept.thaw();
        await until(() => accept.isOver, "the first accept went on");
        await worker.ready();
        await advanced(clock, 1);
        await untilState(secondUrl, task.id, "TASK_STATE_INPUT_REQUIRED");
        expect(seen.confirmations).toHaveLength(1);
        expect(await queue.countByStatus()).toMatchObject({ queued: 0, running: 0 });
      },
    );

    test()(
      "a resend that is refused leaves the root another instance queued meanwhile alone, its files kept",
      async ({ apps, clock, mockModel }) => {
        mockModel(DeskClerkAgent).thenReturn(callTool(ConfirmOrderTool, { orderId: "7" }));
        const { first, second, worker, firstUrl, secondUrl, rowOf } = await opened(apps);
        const deleted = vi.spyOn(second.resolve(FileRepository), "deleteByOwner");
        const accept = held(first.resolve(ExecutionRecordRepository), "createThread", "before");
        const task = taskOf(await rpc(firstUrl, "SendMessage", sendDesk("m-1")));
        await until(() => accept.isReached, "the first accept is held");
        const refused = { isDone: false };
        vi.spyOn(second.resolve(ExecutionRecordRepository), "createThread").mockImplementationOnce(
          async () => {
            accept.thaw();
            await until(
              async () => (await rowOf(task.id)) === ExecutionRecordStatus.Queued,
              "the first is queued",
            );
            refused.isDone = true;
            throw new Error("the store blinked");
          },
        );

        await rpc(secondUrl, "SendMessage", sendDesk("m-1"));
        await until(() => refused.isDone, "the resend is refused");

        await worker.ready();
        await advanced(clock, 1);
        await untilState(secondUrl, task.id, "TASK_STATE_INPUT_REQUIRED");
        expect(seen.confirmations).toHaveLength(1);
        expect(deleted).not.toHaveBeenCalled();
      },
    );

    test()(
      "a task answered CANCELED before its accept kept the id never runs, whatever that accept queues once thawed",
      async ({ apps, clock }) => {
        const { first, worker, firstUrl, secondUrl, recordOf } = await opened(apps);
        const accept = held(first.resolve(ExecutionLeaseRepository), "claimExecutionId", "before");
        const task = taskOf(await rpc(firstUrl, "SendMessage", sendDesk("m-1")));
        await until(() => accept.isReached, "the first accept is held");

        const cancelled = taskOf(await rpc(secondUrl, "CancelTask", { id: task.id }));
        expect(cancelled.status.state).toBe("TASK_STATE_CANCELED");
        accept.thaw();
        await until(() => accept.isOver, "the first accept went on");

        await worker.ready();
        await advanced(clock, 3);
        // no model is scripted: a step of the root would fail the case
        expect(seen.confirmations).toEqual([]);
        expect([undefined, "cancelled"]).toContain(await recordOf(task.id));
        expect(await stateOf(secondUrl, task.id)).toBe("TASK_STATE_CANCELED");
      },
    );

    test()(
      "a task canceled after its accept kept the id and before its row: the root queued since ends with no step run",
      async ({ apps, clock }) => {
        const { first, worker, firstUrl, secondUrl, rowOf } = await opened(apps);
        const accept = held(first.resolve(ExecutionLeaseRepository), "claimExecutionId", "after");
        const task = taskOf(await rpc(firstUrl, "SendMessage", sendDesk("m-1")));
        await until(() => accept.isReached, "the first accept is held");

        expect((await rpc(secondUrl, "CancelTask", { id: task.id })).body.error).toBeUndefined();
        accept.thaw();
        await until(async () => (await rowOf(task.id)) !== undefined, "the first accept queued it");

        await worker.ready();
        await advanced(clock, 3);
        await untilState(secondUrl, task.id, "TASK_STATE_CANCELED");
        expect(seen.confirmations).toEqual([]);
      },
    );

    test()(
      "a root that waits in the queue with no record yet is not lost: polled past the start timeout, its task still runs",
      async ({ apps, clock, mockModel }) => {
        mockModel(DeskClerkAgent).thenReturn(callTool(ConfirmOrderTool, { orderId: "7" }));
        const { first, worker, firstUrl, rowOf, recordOf } = await opened(apps);
        // the accept stopped between the row and the record; no worker is free for a while
        vi.spyOn(
          first.resolve(ExecutionRecordRepository),
          "appendIfRunAbsent",
        ).mockRejectedValueOnce(new Error("the store blinked"));
        const task = taskOf(await rpc(firstUrl, "SendMessage", sendDesk("m-1")));
        await until(
          async () => (await rowOf(task.id)) === ExecutionRecordStatus.Queued,
          "the root is queued",
        );
        expect(await recordOf(task.id)).toBeUndefined();

        await advanced(clock, 3);
        expect(["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"]).toContain(
          await stateOf(firstUrl, task.id),
        );

        expect(await rowOf(task.id)).toBe("queued");
        await worker.ready();
        await advanced(clock, 1);
        await untilState(firstUrl, task.id, "TASK_STATE_INPUT_REQUIRED");
        expect(seen.confirmations).toHaveLength(1);
      },
    );
  });
