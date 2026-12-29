/**
 * #1614 AC3: an Ingress instance's A2A listener takes a task into the durable root queue and a Worker
 * instance runs it: the task's id is the root's id, a resend of the message is one root, a follow-up
 * records its answer for a worker, and a skill that answers with a direct message is refused when the
 * listener is created.
 */
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { A2A_SKILLS_EXTENSION, a2aHttpListener } from "../../src/a2a/index.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { callTool, replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import {
  ConfirmOrderTool,
  DeskClerkAgent,
  resetPauses,
  seen,
} from "../channels/fixtures/pauses.workflow.js";
import { until } from "../helpers/until.js";
import { BearerAuthenticator, resetAsked } from "./fixtures/bearer-authenticator.js";
import { DirectApplication, QuotesA2AExpose } from "./fixtures/direct.application.js";
import { DeskA2AExpose, ServedPausesApplication } from "./fixtures/served-pauses.application.js";
import { data, rpc, text, userMessage, type RpcAnswer } from "./server/rpc.js";

const DESK = { [A2A_SKILLS_EXTENSION]: { skill: "desk-workflow-start" } };
const listener = { endpoint: DeskA2AExpose, authenticator: BearerAuthenticator };
const servers: Server[] = [];

beforeEach(() => {
  resetPauses();
  resetAsked();
});
afterEach(async () => {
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

const roles = testWith(ServedPausesApplication, {
  storage: "listed",
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
  allowNetwork: ["127.0.0.1"],
});

const instancesOf = (apps: readonly TestApp[]) => {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("two instances");
  return { ingress, worker };
};

describe("#1614 AC3: A2A task intake on an Ingress instance", () => {
  roles(
    "AC3: a SendMessage on an Ingress instance queues the task's root under the task's id; a Worker runs it",
    async ({ apps, clock, mockModel }) => {
      mockModel(DeskClerkAgent).thenReturn(callTool(ConfirmOrderTool, { orderId: "7" }));
      const { ingress, worker } = instancesOf(apps);
      const url = await serverOf(ingress);

      const accepted = taskOf(await rpc(url, "SendMessage", sendDesk("m-1")));

      // queued, not run: no worker exists yet, and the task is as accepted
      const queue = ingress.resolve(RootExecutionQueueRepository);
      expect((await queue.findByTenantIdAndExecutionId("default", accepted.id))?.status).toBe(
        "queued",
      );
      const records = ingress.resolve(ExecutionRecordRepository);
      expect((await records.findByTenantIdAndRunId("default", accepted.id))?.status).toBe("queued");
      expect(await stateOf(url, accepted.id)).toBe("TASK_STATE_SUBMITTED");
      expect(seen.confirmations).toEqual([]);

      await worker.ready();
      await clock.advance(seconds(31));

      await untilState(url, accepted.id, "TASK_STATE_INPUT_REQUIRED");
      expect(seen.confirmations).toHaveLength(1);
    },
  );

  roles(
    "review B1, F1: a thread write that fails queues no root: the task is FAILED and nothing ever runs it",
    // no model is scripted: a turn of a root queued anyway would fail the test
    async ({ apps, clock }) => {
      const { ingress, worker } = instancesOf(apps);
      const url = await serverOf(ingress);
      const records = ingress.resolve(ExecutionRecordRepository);
      vi.spyOn(records, "createThread").mockRejectedValueOnce(new Error("the store blinked"));

      const accepted = taskOf(await rpc(url, "SendMessage", sendDesk("m-b1")));

      await untilState(url, accepted.id, "TASK_STATE_FAILED");
      const queue = ingress.resolve(RootExecutionQueueRepository);
      expect(await queue.findByTenantIdAndExecutionId("default", accepted.id)).toBeUndefined();
      await worker.ready();
      await clock.advance(seconds(31));
      expect(seen.confirmations).toEqual([]);
      expect(await stateOf(url, accepted.id)).toBe("TASK_STATE_FAILED");
    },
  );

  roles(
    "AC3: a resend of the message on an Ingress instance is the same task and one root",
    async ({ apps }) => {
      const { ingress } = instancesOf(apps);
      const url = await serverOf(ingress);

      const first = taskOf(await rpc(url, "SendMessage", sendDesk("m-1")));
      const again = taskOf(await rpc(url, "SendMessage", sendDesk("m-1")));

      expect(again.id).toBe(first.id);
      const queue = ingress.resolve(RootExecutionQueueRepository);
      expect((await queue.countByStatus()).queued).toBe(1);
    },
  );

  roles(
    "AC3: a follow-up on an Ingress instance records its answer (enqueueResume) and a Worker finishes the task",
    async ({ apps, clock, mockModel }) => {
      mockModel(DeskClerkAgent).thenReturn(
        callTool(ConfirmOrderTool, { orderId: "7" }),
        replyWith("Confirmed."),
      );
      const { ingress, worker } = instancesOf(apps);
      const url = await serverOf(ingress);
      await worker.ready();
      const accepted = taskOf(await rpc(url, "SendMessage", sendDesk("m-1")));
      await clock.advance(seconds(31));
      await untilState(url, accepted.id, "TASK_STATE_INPUT_REQUIRED");

      const followUp = await rpc(url, "SendMessage", {
        message: userMessage("m-2", [data({ decision: { approved: true } })], {
          taskId: accepted.id,
        }),
        configuration: { returnImmediately: true },
      });

      expect(followUp.body.error).toBeUndefined();
      // #1609: the answered pause is asked for no more, though no worker moved the tree yet
      expect(taskOf(followUp).status.state).toBe("TASK_STATE_WORKING");
      expect(await stateOf(url, accepted.id)).toBe("TASK_STATE_WORKING");
      await clock.advance(seconds(31));
      await untilState(url, accepted.id, "TASK_STATE_COMPLETED");
      expect(seen.confirmed).toEqual(["7"]);
    },
  );
});

describe("#1614 AC3: a direct-reply skill on an Ingress instance", () => {
  const direct = testWith(DirectApplication, {
    storage: "listed",
    instances: [{ role: ExecutionRole.Ingress }],
  });

  direct(
    "AC3: A2AReply.Message is refused when the listener is created, with a configuration error",
    async ({ app }) => {
      await app.ready();
      expect(() =>
        a2aHttpListener(app, {
          endpoint: QuotesA2AExpose,
          authenticator: BearerAuthenticator,
          publicUrl: "http://127.0.0.1:1",
        }),
      ).toThrow(ConfigError.Option);
      expect(() =>
        a2aHttpListener(app, {
          endpoint: QuotesA2AExpose,
          authenticator: BearerAuthenticator,
          publicUrl: "http://127.0.0.1:1",
        }),
      ).toThrow(/a2a\.message-skill-on-ingress.*quote-workflow-start/);
    },
  );
});
