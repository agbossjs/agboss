import { expect } from "vitest";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { childOf } from "./execution-history-calls-data.js";
import { pausedRunOf } from "./paused-execution-data.js";
import { toolCallsOf } from "./tool-calls-data.js";

type Instances = ContractInstances<PausedExecutionRepository>;

/** The one paused execution of a thread (#265). */
export const BY_THREAD_CASES: readonly ContractCase<PausedExecutionRepository>[] = [
  {
    name: "a saved pause is found on the other instance as written, its versions with it",
    run: async ({ first, second }: Instances): Promise<void> => {
      const paused = pausedRunOf("thread-1");

      await first.save(paused);

      expect(await second.findByTenantIdAndThreadId("default", "thread-1")).toEqual(paused);
      expect(await second.findByTenantIdAndThreadId("default", "thread-2")).toBeUndefined();
    },
  },
  {
    name: "a paused run with tool calls that gave no output (#1923), its own and a child's, is found with them",
    run: async ({ first, second }: Instances): Promise<void> => {
      const { run, ...versions } = pausedRunOf("thread-1");
      const toolCalls = toolCallsOf("the desk is closed");
      const children = [{ ...childOf("x"), toolCalls }];
      const paused = { ...versions, run: { ...run, data: { ...run.data, toolCalls, children } } };

      await first.save(paused);

      const found = await second.findByTenantIdAndThreadId("default", "thread-1");
      expect(found?.run.data.toolCalls).toEqual(toolCalls);
      expect(found?.run.data.children?.[0]?.toolCalls).toEqual(toolCalls);
    },
  },
  {
    name: "a later pause of the thread replaces the earlier one; a delete forgets it",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.save(pausedRunOf("thread-1", "run-1"));
      await first.save(pausedRunOf("thread-1", "run-2"));

      const latest = await second.findByTenantIdAndThreadId("default", "thread-1");
      await second.deleteByTenantIdAndThreadId("default", "thread-1");

      expect(latest?.run.runId).toBe("run-2");
      expect(await first.findByTenantIdAndThreadId("default", "thread-1")).toBeUndefined();
    },
  },
];
