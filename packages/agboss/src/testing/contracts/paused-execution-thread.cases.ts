import { expect } from "vitest";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { pausedRunOf } from "./paused-execution-data.js";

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
