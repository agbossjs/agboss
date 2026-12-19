import { describe, expect, it } from "vitest";
import { Tool } from "../../../src/components/decorators.js";
import {
  ExternalTask,
  PauseRespondent,
  ToolApproval,
} from "../../../src/channels/pause-targets.js";
import { Text } from "../../../src/dto/index.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { inline, Ttl } from "../../../src/index.js";
import { hours, seconds, days } from "../../../src/units/index.js";
import { onStart } from "../fixtures/paths.js";

/**
 * #1457 (shard `flow-shape`): `[pause.remind-before-below-tick]` — a `remindBefore` shorter than the pause timers' tick
 * (5 s) on a tool's approval or an external-task step.
 */

class RemindAskDto {
  @Text({ prompt: "what is asked" })
  item!: string;
}

class RemindDoneDto {
  @Text({ prompt: "what was done" })
  status!: string;
}

let count = 0;

/** A workflow whose agent has `tools` (each a tool with the given approval) and, optionally, an external-task step. */
function warningsOf(remindBefore: number, how: "tool" | "step" | "two-tools"): readonly unknown[] {
  count += 1;
  const n = String(count);
  const target = {
    description: "x",
    respondent: PauseRespondent.Owner,
    timeout: hours(1),
    remindBefore,
  } as const;

  @ToolApproval({ ...target, name: `remind-${n}-tool-approval` } as never)
  class RemindToolApproval {}

  @Tool({
    name: `remind-${n}-tool`,
    description: "x",
    effect: "read-only",
    input: RemindAskDto,
    output: RemindDoneDto,
    approval: RemindToolApproval,
  })
  class RemindTool {
    execute(): Promise<RemindDoneDto> {
      return Promise.resolve({ status: "done" });
    }
  }

  @Tool({
    name: `remind-${n}-other-tool`,
    description: "x",
    effect: "read-only",
    input: RemindAskDto,
    output: RemindDoneDto,
    approval: RemindToolApproval,
  })
  class RemindOtherTool {
    execute(): Promise<RemindDoneDto> {
      return Promise.resolve({ status: "done" });
    }
  }

  @Tool({
    name: `remind-${n}-plain-tool`,
    description: "x",
    effect: "read-only",
    input: RemindAskDto,
    output: RemindDoneDto,
  })
  class RemindPlainTool {
    execute(): Promise<RemindDoneDto> {
      return Promise.resolve({ status: "done" });
    }
  }

  @ExternalTask({
    ...target,
    name: `remind-${n}-external-task`,
    input: RemindAskDto,
    output: RemindDoneDto,
  } as never)
  class RemindExternalTask {}

  @WorkflowStart({ name: `remind-${n}-workflow-start`, description: "x", input: RemindAskDto })
  class RemindWorkflowStart {}

  @WorkflowFinish({ name: `remind-${n}-workflow-finish`, description: "x", output: RemindDoneDto })
  class RemindWorkflowFinish {}

  const tools =
    how === "tool"
      ? [RemindTool, RemindPlainTool]
      : how === "two-tools"
        ? [RemindTool, RemindOtherTool]
        : [];
  @Agent({
    name: `remind-${n}-agent`,
    description: "x",
    prompt: inline("Do it."),
    model: "moonshotai/kimi-k2.6",
    input: { ask: RemindAskDto },
    output: RemindDoneDto,
    ...(tools.length === 0 ? {} : { tools }),
  })
  class RemindAgent {}

  const flow =
    how === "step"
      ? [
          onStart(RemindWorkflowStart)
            .toAgent(RemindAgent)
            .toExternalTask(RemindExternalTask)
            .toFinish(RemindWorkflowFinish),
        ]
      : [onStart(RemindWorkflowStart).toAgent(RemindAgent).toFinish(RemindWorkflowFinish)];

  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: `remind-${n}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow,
  })
  class RemindWorkflow {}

  return checkWorkflow(RemindWorkflow)
    .warnings.filter(({ code }) => code === "pause.remind-before-below-tick")
    .map(({ message, nodes }) => ({
      message: message.replace(/^remind-\d+-workflow: /, ""),
      nodes,
    }));
}

const below = (name: string, ms: number) => ({
  message: `${name}: remindBefore (${String(ms)} ms) is shorter than the pause timers' tick (5000 ms) — its reminder can be skipped; use at least 5000 ms`,
  nodes: [name],
});

describe("#1457 [pause.remind-before-below-tick]", () => {
  it("a tool's approval whose remindBefore is below the tick warns, once for two tools of it", () => {
    expect(warningsOf(seconds(4), "tool")).toEqual([below("remind-1-tool-approval", 4000)]);
    expect(warningsOf(seconds(4), "two-tools")).toHaveLength(1);
  });

  it("an external-task step whose remindBefore is below the tick warns", () => {
    const found = warningsOf(seconds(1), "step");

    expect(found).toHaveLength(1);
    expect(found).toEqual([
      {
        nodes: [expect.stringMatching(/^remind-\d+-external-task$/)],
        message: expect.stringMatching(
          /^remind-\d+-external-task: remindBefore \(1000 ms\) is shorter than the pause timers' tick \(5000 ms\) — its reminder can be skipped; use at least 5000 ms$/,
        ),
      },
    ]);
  });

  it("a remindBefore of exactly the tick, or above it, warns of nothing", () => {
    expect(warningsOf(seconds(5), "tool")).toEqual([]);
    expect(warningsOf(seconds(6), "step")).toEqual([]);
  });

  it("an agent without tools has no targets", () => {
    expect(warningsOf(seconds(1), "step")).toHaveLength(1);
  });
});
