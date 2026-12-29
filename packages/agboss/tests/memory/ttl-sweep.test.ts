/**
 * #1303c: `@Memory({ ttl })` is what the recovery sweep removes an idle thread by — each workflow's
 * own ttl from its own memory; a stateless workflow and a `Ttl.Forever` memory are never swept.
 */
import { describe, expect, it } from "vitest";
import {
  Agent,
  Application,
  Memory,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { applicationOf } from "../../src/application/assemble.js";
import { retentionSourcesOf } from "../../src/application/retention-sources.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { idleThreadsExpiry } from "../../src/infrastructure/retention-idle-threads.js";
import { MIN_TREE_METADATA_HORIZON } from "../../src/infrastructure/ended-tree-gc.js";
import { record } from "../../src/testing/contracts/execution-record-idle-sweep.cases.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";
import { hours, days, minutes, type Milliseconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

@Memory({
  name: "hour-memory",
  description: "An hour",
  ttl: hours(1),
  uncompactedTurns: 2,
  keptHistory: { maxTurns: 1000 },
})
class HourMemory {}

@Memory({
  name: "forever-memory",
  description: "For ever",
  ttl: Ttl.Forever,
  keptHistory: { maxTurns: 1000 },
})
class ForeverMemory {}

const workflowOf = (name: string, memory?: Class, runTtl?: Milliseconds | Ttl) => {
  @WorkflowStart({
    name: `${name}-workflow-start`,
    description: "A message",
    input: WorkflowStartTextDto,
  })
  class Start {}
  @WorkflowFinish({
    name: `${name}-workflow-finish`,
    description: "The answer",
    output: WorkflowFinishTextDto,
  })
  class Finish {}
  @Agent({
    name: `${name}-agent`,
    description: "Answers",
    prompt: inline("Answer."),
    model: "test/chat",
  })
  class Replier {}
  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: `${name}-workflow`,
    version: "1.0.0",
    ...(runTtl === undefined ? {} : { runTtl }),
    historyTtl: Ttl.Forever,
    flow: [onStart(Start).toAgent(Replier).toFinish(Finish)],
    ...(memory === undefined ? {} : { memory }),
  })
  class Named {}
  return Named;
};

const ttlsOf = async (
  workflows: readonly Class[],
  records: object,
  retention?: { readonly idleThreadTtl: Milliseconds | Ttl.Forever },
) => {
  @Application({
    name: "ttl-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows,
    budgets: TEST_BUDGETS,
    ...(retention === undefined ? {} : { retention }),
  })
  class TtlApplication {}
  const assembled = await applicationOf(TtlApplication);
  return retentionSourcesOf({ records, clock: {} } as never, assembled);
};

describe("#1303c: the ttl of a workflow's memory reaches the sweep", () => {
  it("lists a workflow whose memory keeps a thread for a duration, by workflow name", async () => {
    const records = {};

    const sources = await ttlsOf([workflowOf("hour", HourMemory)], records);

    expect(sources.threadTtls).toEqual(new Map([["hour-workflow", hours(1)]]));
    expect(sources.threadRecords).toBe(records);
  });

  it("lists no workflow that keeps its runs or its threads for ever", async () => {
    const forever = await ttlsOf([workflowOf("forever", ForeverMemory)], {});
    const stateless = await ttlsOf([workflowOf("plain", undefined, Ttl.Forever)], {});

    expect(forever.threadTtls).toEqual(new Map());
    expect(stateless.threadTtls).toEqual(new Map());
  });
});

describe("#1030: retention.idleThreadTtl is the fallback of the workflows with no memory of their own", () => {
  it("covers a stateless workflow; a workflow's own memory wins, a duration and Ttl.Forever alike", async () => {
    const sources = await ttlsOf(
      [workflowOf("plain"), workflowOf("hour", HourMemory), workflowOf("forever", ForeverMemory)],
      {},
      { idleThreadTtl: hours(24) },
    );

    expect(sources.threadTtls).toEqual(
      new Map([
        ["plain-workflow", hours(24)],
        ["hour-workflow", hours(1)],
      ]),
    );
  });

  it("is Ttl.Forever by default: nothing listed for a workflow with no memory, and Ttl.Forever says so too", async () => {
    const none = await ttlsOf([workflowOf("plain", undefined, Ttl.Forever)], {});
    const forever = await ttlsOf([workflowOf("plain")], {}, { idleThreadTtl: Ttl.Forever });

    expect(none.threadTtls).toEqual(new Map());
    expect(forever.threadTtls).toEqual(new Map());
  });
});

describe("#1661: @Workflow({ runTtl }) is what the sweep removes the threads of a workflow with no memory by", () => {
  it("lists a duration as it is, Ttl.None as 0 (gone once no run of it can still be starting, C3), and never Ttl.Forever; its own wins over the application's", async () => {
    const sources = await ttlsOf(
      [
        workflowOf("week", undefined, days(7)),
        workflowOf("none", undefined, Ttl.None),
        workflowOf("forever", undefined, Ttl.Forever),
        workflowOf("own", undefined, hours(2)),
      ],
      {},
      { idleThreadTtl: hours(24) },
    );

    expect(sources.threadTtls).toEqual(
      new Map([
        ["week-workflow", days(7)],
        ["none-workflow", MIN_TREE_METADATA_HORIZON],
        ["own-workflow", hours(2)],
      ]),
    );
  });
});

describe("C3: a Ttl.None look never removes the thread of a run that is starting", () => {
  it("a thread created a moment before the look (its running record not written yet) survives it, then goes once the horizon is over", async () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const store = createSqliteTurnStore(":memory:", () => now);
    const workflow = workflowOf("none", undefined, Ttl.None);
    const sources = await ttlsOf([workflow], store);
    const threadId = await store.createThread({ workflow: "none-workflow", tenantId: "default" });

    // the look runs between `openThread` and the `running` record of the run
    now = new Date(now.getTime() + 1);
    await idleThreadsExpiry(sources).remove?.(now);
    const survived = await store.hasThread("none-workflow", "default", threadId);

    now = new Date(now.getTime() + MIN_TREE_METADATA_HORIZON + 1);
    await idleThreadsExpiry(sources).remove?.(now);

    expect(survived).toBe(true);
    expect(await store.hasThread("none-workflow", "default", threadId)).toBe(false);
  });
});

describe("#1609: a past turn written into a thread, never run, keeps nothing for ever", () => {
  it("an idle thread that holds a `written` turn of a run goes after its ttl, like one of ended turns", async () => {
    const start = new Date("2026-01-01T00:00:00.000Z");
    const store = createSqliteTurnStore(":memory:", () => start);
    const sources = await ttlsOf([workflowOf("hour", HourMemory)], store);
    const threadId = await store.createThread({ workflow: "hour-workflow", tenantId: "default" });
    for (const status of [ExecutionRecordStatus.Written, ExecutionRecordStatus.Answered])
      await store.append({
        ...record(threadId, `run-${status}`, status),
        ...{ task: "Where is order 9?", replyWith: "Shipped." },
      });

    await idleThreadsExpiry(sources).remove?.(new Date(start.getTime() + hours(1) - 1));
    expect(await store.lastTurns("default", threadId, 100)).toHaveLength(2);

    const removed = await idleThreadsExpiry(sources).remove?.(
      new Date(start.getTime() + days(3650)),
    );
    expect(removed).toBe(1);
    expect(await store.lastTurns("default", threadId, 100)).toEqual([]);
  });

  it("past turns written into a thread in use, by a clock at their own time, never make it idle", async () => {
    const now = new Date("2026-02-01T00:00:00.000Z");
    let clock = new Date(now.getTime() - days(30));
    const store = createSqliteTurnStore(":memory:", () => clock);
    const sources = await ttlsOf([workflowOf("hour", HourMemory)], store);
    const threadId = await store.createThread({ workflow: "hour-workflow", tenantId: "default" });
    await store.append(record(threadId, "run-old", ExecutionRecordStatus.Answered));
    clock = new Date(now.getTime() - minutes(30));
    await store.append(record(threadId, "run-recent", ExecutionRecordStatus.Answered));

    // what a shadow replay of the old execution writes
    clock = new Date(now.getTime() - days(30));
    await store.append(record(threadId, "run-old", ExecutionRecordStatus.Written));

    expect(await idleThreadsExpiry(sources).remove?.(now)).toBe(0);
    expect(await store.lastTurns("default", threadId, 100)).toHaveLength(3);
  });
});
