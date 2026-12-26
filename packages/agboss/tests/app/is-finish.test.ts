import { describe, expect, it } from "vitest";
import {
  ComponentKind,
  ExecutionStatus,
  isFinish,
  WorkflowFinish,
  type ExecutionOutput,
} from "../../src/index.js";
import { WorkflowFinishTextDto } from "../../src/dto/index.js";
import { CostReport } from "../../src/finops/usage.js";

@WorkflowFinish({
  name: "approved-workflow-finish",
  description: "Approved",
  output: WorkflowFinishTextDto,
})
class ApprovedWorkflowFinish {}

@WorkflowFinish({
  name: "rejected-workflow-finish",
  description: "Rejected",
  output: WorkflowFinishTextDto,
})
class RejectedWorkflowFinish {}

const base = {
  threadId: "t-1",
  tenantId: "default",
  executionId: "e-1",
  path: [],
  spend: CostReport.fromUsage([]),
  launches: [],
  children: [],
  handledErrors: [],
  compensations: [],
  toolCalls: [],
  retrievals: [],
};

describe("#1341: isFinish", () => {
  it("matches only a finished result whose finish name equals the class's name", () => {
    const finished: ExecutionOutput<WorkflowFinishTextDto> = {
      ...base,
      status: ExecutionStatus.Finished,
      finish: {
        name: "approved-workflow-finish",
        kind: ComponentKind.WorkflowFinish,
        promptHash: undefined,
        schemaHash: undefined,
      },
      output: { text: "ok" },
      pending: [],
    };
    const paused: ExecutionOutput<WorkflowFinishTextDto> = {
      ...base,
      status: ExecutionStatus.Paused,
      pending: [],
      isExternallyPaused: true,
    };
    const stopped: ExecutionOutput<WorkflowFinishTextDto> = {
      ...base,
      status: ExecutionStatus.Stopped,
      pending: [],
    };
    const cancelled: ExecutionOutput<WorkflowFinishTextDto> = {
      ...base,
      status: ExecutionStatus.Cancelled,
      pending: [],
    };

    expect(isFinish(finished, ApprovedWorkflowFinish)).toBe(true);
    expect(isFinish(finished, RejectedWorkflowFinish)).toBe(false);
    expect(isFinish(paused, ApprovedWorkflowFinish)).toBe(false);
    expect(isFinish(stopped, ApprovedWorkflowFinish)).toBe(false);
    expect(isFinish(cancelled, ApprovedWorkflowFinish)).toBe(false);
  });
});
