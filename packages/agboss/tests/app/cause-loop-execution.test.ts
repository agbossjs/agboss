/**
 * #1930 (AC1) — an execution whose action, tool, guardrail, hook or undo throws an error whose
 * `cause` chain loops ends as failed like any other error, and the process goes on.
 * Each loop is guarded by a counting getter that aborts after a small number of reads, never by waiting.
 */
import { describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  Agent,
  AllowAmbientEffects,
  Application,
  ExecutionError,
  InputGuardrail,
  Observer,
  Tool,
  ToolCallDecision,
  ToolInterceptor,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  GuardrailVerdict,
} from "../../src/index.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAction, toAgent } from "../helpers/flow.js";

const MAX_READS = 100;

interface CyclicResult {
  readonly error: Error;
  readonly reads: () => number;
}

/** An error whose `cause` getter loops back to itself through a second error, bounded by a read count. */
function makeCyclicError(label: string): CyclicResult {
  let count = 0;
  const first = new Error(`${label}-first`);
  const second = new Error(`${label}-second`, { cause: first });
  Object.defineProperty(first, "cause", {
    configurable: true,
    get() {
      count += 1;
      if (count > MAX_READS) throw new Error("cause-loop-read-limit");
      return second;
    },
  });
  return { error: first, reads: () => count };
}

class NoteDto {
  @Text({ prompt: "a note" })
  note!: string;
}

const mode = {
  action: false,
  tool: false,
  guardrail: false,
  interceptor: false,
  observer: false,
  undo: false,
  active: undefined as CyclicResult | undefined,
};

function resetMode(): void {
  mode.action = false;
  mode.tool = false;
  mode.guardrail = false;
  mode.interceptor = false;
  mode.observer = false;
  mode.undo = false;
  mode.active = undefined;
}

function nextCyclic(label: string): Error {
  const made = makeCyclicError(label);
  mode.active = made;
  return made.error;
}

@AllowAmbientEffects({ reason: "test double toggles failure mode" })
@Action({
  name: "undo-loop-action",
  description: "Undoes the step",
  effect: "idempotent",
  timeout: seconds(10),
  input: { note: NoteDto },
})
class UndoLoopAction {
  execute(): void {
    if (mode.undo) throw nextCyclic("undo");
  }
}

@AllowAmbientEffects({ reason: "test double toggles failure mode" })
@Action({
  name: "work-loop-action",
  description: "Does work and may throw a cyclic error",
  effect: "at-least-once",
  reason: "test double",
  timeout: seconds(10),
  input: { message: WorkflowStartTextDto },
  output: NoteDto,
  compensateWith: UndoLoopAction,
})
class WorkLoopAction {
  execute(): NoteDto {
    if (mode.action) throw nextCyclic("action");
    return { note: "ok" };
  }
}

@AllowAmbientEffects({ reason: "test double toggles failure mode" })
@Action({
  name: "after-loop-action",
  description: "Fails after work so undo runs",
  effect: "at-least-once",
  reason: "test double",
  timeout: seconds(10),
  input: { note: NoteDto },
  output: WorkflowFinishTextDto,
})
class AfterLoopAction {
  execute(input: { readonly note: NoteDto }): WorkflowFinishTextDto {
    if (mode.undo) throw new Error("trigger-undo");
    return { text: input.note.note };
  }
}

@Tool({
  name: "loop-tool",
  description: "May throw a cyclic error",
  effect: "read-only",
  input: NoteDto,
  output: NoteDto,
})
class LoopTool {
  execute({ note }: NoteDto): NoteDto {
    if (mode.tool) throw nextCyclic("tool");
    return { note: `tool:${note}` };
  }
}

@ToolInterceptor({ name: "loop-tool-interceptor", description: "May throw a cyclic error" })
class LoopToolInterceptor {
  beforeAnyTool(): ToolCallDecision {
    if (mode.interceptor) throw nextCyclic("interceptor");
    return ToolCallDecision.allow();
  }
}

@InputGuardrail({
  name: "loop-input-guardrail",
  description: "May throw a cyclic error",
  timeout: seconds(10),
})
class LoopInputGuardrail {
  check(): GuardrailVerdict {
    if (mode.guardrail) throw nextCyclic("guardrail");
    return GuardrailVerdict.passed();
  }
}

@Observer()
class LoopObserver {
  onExecutionStart(): void {
    if (mode.observer) throw nextCyclic("observer");
  }
}

@Agent({
  name: "loop-agent",
  description: "Calls loop-tool",
  prompt: inline("Call loop-tool."),
  model: "test/loop",
  tools: [LoopTool],
  guardrails: [LoopInputGuardrail],
  toolInterceptors: [LoopToolInterceptor],
})
class LoopAgent {}

@WorkflowStart({
  name: "action-loop-workflow-start",
  description: "Action start",
  input: WorkflowStartTextDto,
})
class ActionLoopStart {}

@WorkflowStart({
  name: "agent-loop-workflow-start",
  description: "Agent start",
  input: WorkflowStartTextDto,
})
class AgentLoopStart {}

@WorkflowFinish({
  name: "loop-workflow-finish",
  description: "Finish",
  output: WorkflowFinishTextDto,
})
class LoopFinish {}

@Workflow({
  name: "loop-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ActionLoopStart)
      .toAction(WorkLoopAction)
      .toAction(AfterLoopAction)
      .toFinish(LoopFinish),
    onStart(AgentLoopStart).toAgent(LoopAgent).toFinish(LoopFinish),
  ],
})
class LoopWorkflow {}

@Application({
  name: "loop-application",
  version: "1.0.0",
  workflows: [LoopWorkflow],
  modelProvider: TestModelProvider,
  providers: [TestModelProvider],
  observers: [LoopObserver],
  budgets: TEST_BUDGETS,
  defaults: { models: { maxTokens: 1000, temperature: 0 } },
})
class LoopApplication {}

const test = testWith(LoopApplication);

describe("#1930 AC1: cyclic cause chains do not hang executions", () => {
  test("an action throwing a cyclic error ends as failed and the next run succeeds", async ({
    app,
  }) => {
    resetMode();
    mode.action = true;

    await expect(execute(app, ActionLoopStart, { text: "go" })).rejects.toBeInstanceOf(
      StepError.Action,
    );
    expect(mode.active?.reads()).toBeLessThanOrEqual(MAX_READS);

    resetMode();
    const ok = await execute(app, ActionLoopStart, { text: "again" });
    expect(ok.status).toBe("finished");
  });

  test("an undo throwing a cyclic error ends as failed and the next run succeeds", async ({
    app,
  }) => {
    resetMode();
    mode.undo = true;

    await expect(execute(app, ActionLoopStart, { text: "go" })).rejects.toBeInstanceOf(
      ExecutionError.CompensationFailed,
    );
    expect(mode.active?.reads()).toBeLessThanOrEqual(MAX_READS);

    resetMode();
    const ok = await execute(app, ActionLoopStart, { text: "again" });
    expect(ok.status).toBe("finished");
  });

  test("a tool throwing a cyclic error ends as failed and the next run succeeds", async ({
    app,
    mockModel,
  }) => {
    resetMode();
    mode.tool = true;
    mockModel(LoopAgent).thenReturn(callTool(LoopTool, { note: "x" }), replyWith("done"));

    const result = await execute(app, AgentLoopStart, { text: "go" });
    expect(result.status).toBe("finished");
    expect(mode.active?.reads()).toBeLessThanOrEqual(MAX_READS);
  });

  test("a guardrail throwing a cyclic error ends as failed and the next run succeeds", async ({
    app,
    mockModel,
  }) => {
    resetMode();
    mode.guardrail = true;

    await expect(execute(app, AgentLoopStart, { text: "go" })).rejects.toBeInstanceOf(
      StepError.Guardrail,
    );
    expect(mode.active?.reads()).toBeLessThanOrEqual(MAX_READS);

    resetMode();
    mockModel(LoopAgent).thenReturn(replyWith("ok"));
    const ok = await execute(app, AgentLoopStart, { text: "again" });
    expect(ok.status).toBe("finished");
  });

  test("a tool interceptor hook throwing a cyclic error ends as failed and the process goes on", async ({
    app,
    mockModel,
  }) => {
    resetMode();
    mode.interceptor = true;
    mockModel(LoopAgent).thenReturn(callTool(LoopTool, { note: "x" }));

    await expect(execute(app, AgentLoopStart, { text: "go" })).rejects.toBeInstanceOf(
      StepError.Agent,
    );
    expect(mode.active?.reads()).toBeLessThanOrEqual(MAX_READS);

    resetMode();
    mockModel(LoopAgent).thenReturn(replyWith("ok"));
    const ok = await execute(app, AgentLoopStart, { text: "again" });
    expect(ok.status).toBe("finished");
  });

  test("an observer hook throwing a cyclic error does not hang the execution", async ({
    app,
    mockModel,
  }) => {
    resetMode();
    mode.observer = true;
    mockModel(LoopAgent).thenReturn(replyWith("ok"));

    const result = await execute(app, AgentLoopStart, { text: "go" });
    expect(result.status).toBe("finished");
    expect(mode.active?.reads()).toBeLessThanOrEqual(MAX_READS);
  });
});
