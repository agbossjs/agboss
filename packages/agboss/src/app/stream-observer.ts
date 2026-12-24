import type {
  ActionEndEvent,
  AgentEndEvent,
  ExecutionEndEvent,
  ExecutionErrorEvent,
  ExecutionCancelEvent,
  ExecutionPauseEvent,
  ExecutionResumeEvent,
  ExecutionStartEvent,
  ExecutionStopEvent,
  RouterEndEvent,
  ToolEndEvent,
} from "../core/observability.js";
import type { ExecutionObserver } from "../core/observer-hooks.js";
import type { ExecutionEvent, NodeEvent } from "../flow/observers/execution-event.js";
import type { ExecutionSteeredEvent } from "../flow/observers/steer-events.js";
import type {
  ExecutionLeaseTakeoverEvent,
  StepHandedOverEvent,
} from "../flow/observers/audit-log.js";
import { ToolCallStatus } from "../flow/runtime/tool-calls.js";
import type { ExecutionTimelineEvent } from "../infrastructure/execution-stream.repository.js";
import type { RecordedTree } from "./stream-recorder.js";
import type { StreamRecording } from "./stream-recording.js";

/**
 * The execution stream's other events (#1613): what the application's observers hear — already masked like every observer
 * event, never an actor, never a payload — told as the timeline's events. It is the framework's own observer, added only when
 * the application records. A root's pause or end closes the recorder of that tree on this instance, and so does the last of its executions
 * that stops here (a child on a worker, a run handed over).
 */

const treeOf = (event: ExecutionEvent): RecordedTree => ({
  tenantId: event.tenantId,
  rootExecutionId: event.rootExecutionId,
  threadId: event.threadId,
  workflow: event.workflow.name,
});

const stepOf = (event: NodeEvent) => event.step;

export class ExecutionStreamObserver implements ExecutionObserver {
  readonly #started = new Map<string, number>();

  constructor(private readonly recording: StreamRecording) {}

  async #record(event: ExecutionEvent, timeline: ExecutionTimelineEvent): Promise<void> {
    // a tree whose identity cannot be read is not recorded (told once by the recording), and the observer hook does not fail
    const recorder = await this.recording.recorderOf(treeOf(event)).catch(() => undefined);
    recorder?.record({
      at: this.recording.clock.now().toISOString(),
      tenantId: event.tenantId,
      rootExecutionId: event.rootExecutionId,
      executionId: event.executionId,
      ...(event.parentExecutionId === undefined
        ? {}
        : { parentExecutionId: event.parentExecutionId }),
      workflow: event.workflow.name,
      event: timeline,
    });
  }

  /**
   * The execution stopped on this instance (it paused, ended, failed or was handed over): the steps it began and never ended
   * are forgotten, and the tree's recorder is let go with its root or with the last execution of the tree that runs here.
   */
  async #closed(event: ExecutionEvent): Promise<void> {
    const prefix = `${event.executionId}\u0000`;
    for (const key of this.#started.keys()) if (key.startsWith(prefix)) this.#started.delete(key);
    const isRoot = event.executionId === event.rootExecutionId;
    await this.recording.left(treeOf(event), event.executionId, isRoot);
  }

  async onExecutionStart(event: ExecutionStartEvent): Promise<void> {
    this.recording.began(treeOf(event), event.executionId);
    await this.#record(event, {
      kind: "execution-started",
      start: event.workflow.name,
      threadId: event.threadId,
    });
  }

  async onExecutionPause(event: ExecutionPauseEvent): Promise<void> {
    await this.#record(event, {
      kind: "execution-paused",
      ...(event.isHeld === true ? { isHeld: true } : {}),
      ...(event.holdReason === undefined ? {} : { holdReason: event.holdReason }),
      pendingCount: event.pending.length,
    });
    await this.#closed(event);
  }

  async onExecutionResume(event: ExecutionResumeEvent): Promise<void> {
    this.recording.began(treeOf(event), event.executionId);
    await this.#record(event, {
      kind: "execution-resumed",
      reason: event.reason,
    });
  }

  async onExecutionEnd(event: ExecutionEndEvent): Promise<void> {
    await this.#ended(event, "finished", event.finish.name);
  }

  async onExecutionStop(event: ExecutionStopEvent): Promise<void> {
    await this.#ended(event, "stopped");
  }

  async onExecutionCancel(event: ExecutionCancelEvent): Promise<void> {
    await this.#ended(event, "cancelled");
  }

  async onExecutionError(event: ExecutionErrorEvent): Promise<void> {
    const { code } = event.error as { code?: unknown };
    await this.#ended(event, "failed", undefined, typeof code === "string" ? code : undefined);
  }

  async #ended(
    event: ExecutionEvent,
    status: "finished" | "stopped" | "cancelled" | "failed",
    finish?: string,
    errorCode?: string,
  ): Promise<void> {
    await this.#record(event, {
      kind: "execution-ended",
      status,
      ...(finish === undefined ? {} : { finish }),
      ...(errorCode === undefined ? {} : { errorCode }),
    });
    await this.#closed(event);
  }

  async onAgentStart(event: NodeEvent): Promise<void> {
    await this.#stepStarted(event);
  }

  async onRouterStart(event: NodeEvent): Promise<void> {
    await this.#stepStarted(event);
  }

  async onActionStart(event: NodeEvent): Promise<void> {
    await this.#stepStarted(event);
  }

  async #stepStarted(event: NodeEvent): Promise<void> {
    this.#started.set(this.#key(event), this.recording.clock.now().getTime());
    await this.#record(event, { kind: "step-started", step: stepOf(event) });
  }

  async onAgentEnd(event: AgentEndEvent): Promise<void> {
    await this.#stepEnded(event);
  }

  async onRouterEnd(event: RouterEndEvent): Promise<void> {
    await this.#stepEnded(event, event.output.route);
  }

  async onActionEnd(event: ActionEndEvent): Promise<void> {
    await this.#stepEnded(event);
  }

  #key(event: NodeEvent): string {
    return `${event.executionId}\u0000${event.step.idempotencyKey}`;
  }

  async #stepEnded(
    event: NodeEvent & { readonly costUsd?: number },
    decision?: string,
  ): Promise<void> {
    const began = this.#started.get(this.#key(event));
    this.#started.delete(this.#key(event));
    await this.#record(event, {
      kind: "step-ended",
      step: stepOf(event),
      ...(decision === undefined ? {} : { decision }),
      // its spend when the event says it — never 0 for a step whose spend is not known (#1613)
      ...(event.costUsd === undefined ? {} : { costUsd: event.costUsd }),
      durationMs:
        began === undefined ? 0 : Math.max(0, this.recording.clock.now().getTime() - began),
    });
  }

  async onToolEnd(event: ToolEndEvent): Promise<void> {
    await this.#record(event, {
      kind: "tool-ended",
      step: stepOf(event),
      status: ToolCallStatus.Succeeded,
      isResultTruncated: event.isResultTruncated,
    });
  }

  async onExecutionSteered(event: ExecutionSteeredEvent): Promise<void> {
    await this.#record(event, {
      kind: "execution-steered",
      steerId: event.steerId,
      outcome: event.outcome,
      ...(event.targetAgent === undefined ? {} : { targetAgent: event.targetAgent }),
    });
  }

  async onExecutionLeaseTakeover(event: ExecutionLeaseTakeoverEvent): Promise<void> {
    const recorder = await this.recording
      .recorderOf({
        tenantId: event.tenantId,
        rootExecutionId: event.rootExecutionId,
        threadId: "",
        workflow: "",
      })
      .catch(() => undefined);
    recorder?.record({
      at: this.recording.clock.now().toISOString(),
      tenantId: event.tenantId,
      rootExecutionId: event.rootExecutionId,
      executionId: event.leaseExecutionId,
      workflow: "",
      event: {
        kind: "lease-takeover",
        leaseExecutionId: event.leaseExecutionId,
        token: event.token,
        ...(event.previousToken === undefined ? {} : { previousToken: event.previousToken }),
        holderInstanceId: event.holderInstanceId,
        reason: event.reason,
      },
    });
  }

  async onStepHandedOver(event: StepHandedOverEvent): Promise<void> {
    const { nodeId, visitNumber, idempotencyKey } = event.step;
    await this.#record(event, {
      kind: "step-handed-over",
      step: { nodeId, visitNumber, idempotencyKey },
      token: event.token,
      holderInstanceId: event.holderInstanceId,
      reason: event.reason,
      site: event.site,
    });
    await this.#closed(event);
  }
}
