/**
 * #1614 AC2 (#1303b, D8): a root a worker runs from the queue has its own `queued` record on its thread: that is no earlier turn,
 * so a stateless workflow is warned about reusing a thread only when another turn is there.
 */
import { describe, expect, vi } from "vitest";
import {
  Agent,
  Application,
  Injectable,
  Logger,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type LogEntry,
  inline,
  Ttl,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { Window2Memory } from "../helpers/window-memory.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";

const entries: LogEntry[] = [];

@Injectable()
class CollectingLogger extends Logger {
  write(entry: LogEntry): void {
    entries.push(entry);
  }
}

@WorkflowStart({
  name: "chat-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
class ChatStart {}

@WorkflowFinish({
  name: "chat-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class ChatFinish {}

@Agent({
  name: "chat-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "test/chat",
})
class ChatAgent {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "stateless-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ChatStart).toAgent(ChatAgent).toFinish(ChatFinish)],
})
class StatelessWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "remembering-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ChatStart).toAgent(ChatAgent).toFinish(ChatFinish)],
  memory: Window2Memory,
})
class RememberingWorkflow {}

const applicationOf = (workflow: typeof StatelessWorkflow, name: string) => {
  @Application({
    name,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [workflow],
    providers: [CollectingLogger],
    budgets: TEST_BUDGETS,
  })
  class StatelessTestApplication {}
  return StatelessTestApplication;
};

const test = testWith(applicationOf(StatelessWorkflow, "queued-stateless-application"));

const reuseWarnings = () =>
  entries.filter((entry) => entry.code === "memory.thread-reuse-without-memory");

describe("#1614 AC2: a queued root on a thread of a workflow without memory", () => {
  test("AC2: its own queued record is no earlier turn: a fresh thread is not warned about", async ({
    app,
    mockModel,
  }) => {
    entries.length = 0;
    mockModel(ChatAgent).thenReturnAlways(replyWith("ok"));
    await app.ready();
    const appended = vi.spyOn(app.resolve(ExecutionRecordRepository), "append");

    const queued = await app.enqueue(ChatStart, { text: "t1" } as never, {
      threadId: "thread-fresh",
    });

    await expect
      .poll(
        async () =>
          (
            await app
              .resolve(ExecutionRecordRepository)
              .findByTenantIdAndRunId("default", queued.executionId)
          )?.status,
        { timeout: 8000 },
      )
      .toBe("answered");
    // the root's record was `running` when it was queued: the run completes it and appends no second one
    expect(appended).not.toHaveBeenCalled();
    expect(reuseWarnings()).toEqual([]);
  });

  test("AC2: another turn of the thread is an earlier one: warned about, once, for the queued root", async ({
    app,
    mockModel,
  }) => {
    entries.length = 0;
    mockModel(ChatAgent).thenReturnAlways(replyWith("ok"));
    const first = await execute(app, ChatStart, { text: "t1" });

    const queued = await app.enqueue(ChatStart, { text: "t2" } as never, {
      threadId: first.threadId,
    });

    await expect
      .poll(
        async () =>
          (
            await app
              .resolve(ExecutionRecordRepository)
              .findByTenantIdAndRunId("default", queued.executionId)
          )?.status,
        { timeout: 8000 },
      )
      .toBe("answered");
    expect(reuseWarnings().map((entry) => entry.executionId)).toEqual([queued.executionId]);
  });
});
