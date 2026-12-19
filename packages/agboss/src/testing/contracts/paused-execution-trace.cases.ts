import { expect } from "vitest";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { pauseOf } from "./paused-execution-data.js";

/** #1611 AC2: the `traceparent` of the step that paused is kept, on the other instance too: a resume days later links to it. */
export const TRACEPARENT_CASES: readonly ContractCase<PausedExecutionRepository>[] = [
  {
    name: "#1611: a pause's traceparent is kept and read back — the resume after a restart links to it",
    run: async ({ first, second }: ContractInstances<PausedExecutionRepository>): Promise<void> => {
      const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
      const asked = { ...pauseOf("pause-a"), traceparent };

      await first.findOrCreateByStepKey(asked);

      expect((await second.findByTenantIdAndPauseId("default", "pause-a"))?.traceparent).toBe(
        traceparent,
      );
    },
  },
];
