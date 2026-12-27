/**
 * #824 (mutation shard `a2a-server`): a new message's accept on its own — the task saved as
 * submitted with the caller's peer, its execution started under the task's id with exactly the
 * caller's options, once per process; a resend that finds its task (started again only while
 * submitted), one with other content, one whose task is gone; a minted id taken (the next one,
 * three at most); a start the app refused (fenced and ended, unless another start or an execution
 * has the id).
 */
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { describe, expect, it } from "vitest";
import { acceptedTask } from "../../../src/a2a/server/a2a-accept.js";
import { reservedExecutionIdOf } from "../../../src/app/tree-control.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
} from "../../../src/app/execution-control.js";
import { ExecutionRole } from "../../../src/app/execution-role.js";
import { InlineFileRepository } from "../../../src/infrastructure/file.repository.js";
import { AGBossError } from "../../../src/core/errors.js";
import {
  A2ATaskSaveStatus,
  A2ATaskState,
  type NewA2ATask,
} from "../../../src/infrastructure/a2a-task.repository.js";
import { InMemoryA2ATaskRepository } from "../../../src/infrastructure/in-memory-a2a-task.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { seconds } from "../../../src/units/index.js";
import {
  callerOf,
  messageOf,
  NINE,
  refusalOf,
  scriptOf,
  settle,
  SUBMITTED,
  unitParts,
  UnitWorkflowStart,
  WORKING,
} from "./support/unit-parts.js";

class RefusedStartError extends AGBossError {
  static override readonly code: string = "budget.refused";
}

const newTasks = () => new InMemoryA2ATaskRepository(new InMemoryDatabase());
const hello = (contextId = "") => messageOf("m-1", ["hello"], { contextId });

describe("#824: a new message's task", () => {
  it("saved submitted under a minted id, with the caller's peer; started with exactly the caller's options", async () => {
    const script = scriptOf();
    const parts = unitParts(script, newTasks());
    const resolved = { ownerId: "dana", peer: "orders-application", tenant: { tenantId: "acme" } };
    // execution values of a start that declares them: this unit app's types declare none
    Reflect.set(resolved, "execution", { userId: "u-1" });
    const caller = callerOf({ caller: resolved });

    const task = await acceptedTask(parts, caller, hello("ctx-7"));
    await settle();

    expect(task).toMatchObject({
      contextId: "ctx-7",
      callerPeer: "orders-application",
      version: 1,
    });
    expect(task.status).toStrictEqual(SUBMITTED);
    const [run] = script.executions;
    expect([script.executions.length, run?.start, run?.input]).toEqual([
      1,
      UnitWorkflowStart,
      { text: "hello" },
    ]);
    expect(Object.keys(run?.options ?? {}).sort()).toEqual(
      ["execution", "onStream", "ownerId", "tenant", "threadId"].sort(),
    );
    expect(run?.options).toMatchObject({
      threadId: "ctx-7",
      tenant: { tenantId: "acme" },
      ownerId: "dana",
      execution: { userId: "u-1" },
    });
    expect(reservedExecutionIdOf(run?.options ?? {})).toBe(task.taskId);
  });

  it("a caller with nothing but itself: no peer, no tenant, owner or values, no deadline; a context minted", async () => {
    const script = scriptOf();
    const caller = callerOf({ caller: {}, ownerId: undefined });

    const tasks = newTasks();
    const saved: NewA2ATask[] = [];
    const recording = Object.assign(Object.create(tasks) as InMemoryA2ATaskRepository, {
      saveIfAbsent: (task: NewA2ATask) => {
        saved.push(task);
        return tasks.saveIfAbsent(task);
      },
    });

    const task = await acceptedTask(unitParts(script, recording), caller, hello());
    await settle();

    expect("callerPeer" in task).toBe(false);
    expect(saved.map((one) => "callerPeer" in one)).toEqual([false]);
    expect(task.contextId).toBe("minted-thread");
    expect(Object.keys(script.executions[0]?.options ?? {})).toEqual(["threadId", "onStream"]);
  });

  it("a context or a message id that is no key's text is -32602, naming the field", async () => {
    const parts = unitParts(scriptOf(), newTasks());

    expect(await refusalOf(acceptedTask(parts, callerOf(), hello("c\uD800")))).toBe(
      "RequestMalformedError a2a.invalid-id: contextId is not a valid id",
    );
    expect(await refusalOf(acceptedTask(parts, callerOf(), messageOf("m\uD800", ["x"])))).toBe(
      "RequestMalformedError a2a.invalid-id: messageId is not a valid id",
    );
  });
});

describe("#824: a message sent again", () => {
  it("while its run here goes on: the same task, no second run, no second id minted", async () => {
    let release = (): void => undefined;
    const script = scriptOf({ hold: new Promise<void>((resolve) => (release = resolve)) });
    const parts = unitParts(script, newTasks());

    const first = await acceptedTask(parts, callerOf(), hello());
    const again = await acceptedTask(parts, callerOf(), hello());
    release();
    await settle();

    expect(again.taskId).toBe(first.taskId);
    expect(script.executions).toHaveLength(1);
    expect(script.calls.filter((call) => call.startsWith("mint"))).toHaveLength(1);
  });

  it("its task still submitted (the first start lost): started again under the same id; one that runs: not", async () => {
    const tasks = newTasks();
    const script = scriptOf();
    const parts = unitParts(script, tasks);
    const first = await acceptedTask(parts, callerOf(), hello());
    await settle();

    await acceptedTask(parts, callerOf(), hello());
    await settle();
    await tasks.compareAndSetStatus(first, 1, WORKING, NINE);
    await acceptedTask(parts, callerOf(), hello());
    await settle();

    expect(script.executions.map(({ options }) => reservedExecutionIdOf(options))).toEqual([
      first.taskId,
      first.taskId,
    ]);
  });

  it("with other content: -32602; its task swept: not found", async () => {
    const tasks = newTasks();
    const parts = unitParts(scriptOf(), tasks);
    const task = await acceptedTask(parts, callerOf(), hello());
    const gone = Object.assign(Object.create(tasks) as InMemoryA2ATaskRepository, {
      findById: () => Promise.resolve(undefined),
    });

    expect(await refusalOf(acceptedTask(parts, callerOf(), messageOf("m-1", ["bye"])))).toBe(
      "RequestMalformedError a2a.message-id-reused: messageId reused with different content",
    );
    expect(await refusalOf(acceptedTask(unitParts(scriptOf(), gone), callerOf(), hello()))).toBe(
      "TaskNotFoundError: task not found",
    );
    expect(task.taskId).toMatch(/^minted-/u);
  });
});

describe("#824: a minted id another task has", () => {
  /** A store whose first `taken` saves find the minted id taken. */
  const takingStore = (taken: number) => {
    const tasks = newTasks();
    let saves = 0;
    return Object.assign(Object.create(tasks) as InMemoryA2ATaskRepository, {
      saveIfAbsent: (task: NewA2ATask) => {
        saves += 1;
        return saves <= taken
          ? Promise.resolve({ status: A2ATaskSaveStatus.TaskIdTaken })
          : tasks.saveIfAbsent(task);
      },
    });
  };

  it("the next one is minted; the third taken is the request failed", async () => {
    const once = scriptOf();
    const thrice = scriptOf();

    const task = await acceptedTask(unitParts(once, takingStore(1)), callerOf(), hello());
    const failed = await refusalOf(
      acceptedTask(unitParts(thrice, takingStore(3)), callerOf(), hello()),
    );

    expect(once.calls.filter((call) => call.startsWith("mint"))).toHaveLength(2);
    expect(task.status.state).toBe(A2ATaskState.Submitted);
    expect(failed).toBe("A2AInternalError: the request failed");
    expect(thrice.calls.filter((call) => call.startsWith("mint"))).toHaveLength(3);
  });
});

describe("#824: a start the app refused", () => {
  const refusedWith = async (runError: Error, state = DurableExecutionStatus.NotStarted) => {
    const tasks = newTasks();
    const script = scriptOf({ runError, state: { status: state } as never });
    const task = await acceptedTask(unitParts(script, tasks), callerOf(), hello());
    await settle();
    return { script, read: await tasks.findById(task) };
  };

  it("before its execution began: fenced, then FAILED with the refusal's code", async () => {
    const { script, read } = await refusedWith(
      new ExecutionError.DuplicateExecutionId({ generator: "G" }),
    );
    const refused = await refusedWith(Object.assign(new Error("x"), { name: "BudgetError" }));

    expect(script.calls.filter((call) => call.startsWith("claim"))).toEqual([]);
    expect(read?.status).toStrictEqual(SUBMITTED);
    expect(refused.script.calls).toContain(`claim ${refused.read?.taskId ?? ""}`);
    expect(refused.read?.status).toMatchObject({
      state: A2ATaskState.Failed,
      errorCode: "internal",
    });
    const coded = await refusedWith(new RefusedStartError("no budget"));
    expect(coded.read?.status).toMatchObject({
      state: A2ATaskState.Failed,
      errorCode: "budget.refused",
    });
  });

  it("an execution that began under the id: its records end it, the task is left", async () => {
    const { read } = await refusedWith(new Error("x"), DurableExecutionStatus.Running);

    expect(read?.status).toStrictEqual(SUBMITTED);
  });

  it("not fenced and cancel not unstarted: the task is left; deleteByOwner runs only on an Ingress app with the task's owner", async () => {
    const deleted: unknown[] = [];
    const store = Object.assign(new InlineFileRepository(), {
      deleteByOwner: (owner: unknown) => {
        deleted.push(owner);
        return Promise.resolve();
      },
    });
    const files = {
      store,
      transport: undefined,
      fetches: unitParts(scriptOf(), newTasks()).files.fetches,
      slotsOf: unitParts(scriptOf(), newTasks()).files.slotsOf,
    };

    const tasksUnfenced = newTasks();
    const unfencedScript = scriptOf({
      runError: new Error("x"),
      state: { status: DurableExecutionStatus.NotStarted } as never,
      claims: false,
      cancel: ExecutionCancelOutcome.Requested,
    });
    const unfencedTask = await acceptedTask(
      unitParts(unfencedScript, tasksUnfenced, { files }),
      callerOf(),
      hello(),
    );
    await settle();
    expect((await tasksUnfenced.findById(unfencedTask))?.status).toStrictEqual(SUBMITTED);
    expect(deleted).toEqual([]);

    const tasksNonIngress = newTasks();
    const nonIngressScript = scriptOf({
      runError: new RefusedStartError("refused"),
      state: { status: DurableExecutionStatus.NotStarted } as never,
      claims: true,
    });
    const nonIngressTask = await acceptedTask(
      unitParts(nonIngressScript, tasksNonIngress, { files }),
      callerOf(),
      hello("ctx-non-ingress"),
    );
    await settle();
    expect((await tasksNonIngress.findById(nonIngressTask))?.status).toMatchObject({
      state: A2ATaskState.Failed,
      errorCode: "budget.refused",
    });
    expect(deleted).toEqual([]);

    const tasksIngress = newTasks();
    const ingressScript = scriptOf({
      runError: new RefusedStartError("refused"),
      state: { status: DurableExecutionStatus.NotStarted } as never,
      claims: true,
    });
    const base = unitParts(ingressScript, tasksIngress, { files });
    const ingressApp = Object.assign(base.app, {
      role: ExecutionRole.Ingress,
      enqueue: () => Promise.reject(new RefusedStartError("refused")),
      enqueueResume: () => Promise.resolve(undefined),
    });
    const ingressTask = await acceptedTask(
      { ...base, app: ingressApp },
      callerOf(),
      hello("ctx-ingress"),
    );
    await settle();
    expect((await tasksIngress.findById(ingressTask))?.status).toMatchObject({
      state: A2ATaskState.Failed,
      errorCode: "budget.refused",
    });
    expect(deleted).toEqual([{ tenantId: ingressTask.tenantId, ownerId: ingressTask.taskId }]);
  });
});

describe("#811 (s17): the answer is the task as it is now, never as it was saved", () => {
  it("settled by another instance between its save and the answer: the answer says so", async () => {
    const tasks = newTasks();
    const save = tasks.saveIfAbsent.bind(tasks);
    // another instance's read repair settles the task right after this pass saved it
    tasks.saveIfAbsent = async (task: NewA2ATask) => {
      const saved = await save(task);
      if (saved.status === A2ATaskSaveStatus.Saved) {
        const lost = { state: A2ATaskState.Failed, pendingPauses: [], errorCode: "a2a.start-lost" };
        const key = { tenantId: saved.task.tenantId, taskId: saved.task.taskId };
        await tasks.compareAndSetStatus(key, saved.task.version, lost, NINE);
      }
      return saved;
    };
    const parts = unitParts(scriptOf(), tasks);

    const task = await acceptedTask(parts, callerOf(), hello());
    await settle();

    expect(task.status).toMatchObject({ state: A2ATaskState.Failed, errorCode: "a2a.start-lost" });
    expect(task.version).toBe(2);
  });

  it("a task the store lost right after saving it: the request failed, logged, never the stale answer", async () => {
    const tasks = newTasks();
    tasks.findById = () => Promise.resolve(undefined);
    const script = scriptOf();
    const parts = unitParts(script, tasks);

    const refused = await refusalOf(acceptedTask(parts, callerOf(), hello()));
    await settle();

    expect(refused).toBe("A2AInternalError: the request failed");
    expect(script.warnings).toEqual([
      expect.stringMatching(
        /^a2a\.task-vanished task \S+ was saved and is gone: the request failed /,
      ),
    ]);
  });
});
