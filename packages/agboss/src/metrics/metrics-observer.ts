import { isExecutionCancelled } from "../core/execution-cancelled.js";
import type { Counter, Meter } from "@opentelemetry/api";
import type {
  ExecutionCancelEvent,
  ExecutionEndEvent,
  ExecutionErrorEvent,
  ExecutionPauseEvent,
  ExecutionStopEvent,
} from "../core/observability.js";
import type { ExecutionObserver } from "../core/observer-hooks.js";
import type { UnknownCostTally } from "../core/observer-manager.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { CompensationEndEvent } from "../flow/observers/compensation-events.js";
import type {
  ExecutionLeaseTakeoverEvent,
  StepHandedOverEvent,
  ToolAnswerWithheldEvent,
} from "../flow/observers/audit-log.js";
import type { CircuitStateChangeEvent } from "../flow/observers/circuit-state.js";
import type { ModelFallbackEvent } from "../flow/observers/model-fallback.js";
import type { ModelMeters } from "./call-meters.js";
import { ExecutionOutcome, METRICS, type MetricSpec } from "./metric-catalog.js";

/**
 * The instance's counters (#485): a built-in observer, called unmasked before the project's — it
 * reads enums and workflow names only, never a tenant, an id or a message.
 */

export const counterOf = (meter: Meter, spec: MetricSpec): Counter =>
  meter.createCounter(spec.name, { unit: spec.unit, description: spec.description });

/**
 * `agboss.instance.executions.ended`'s outcome of a failure: a failure, or a child's cancel (a
 * root's cancel is `onExecutionCancel`, #1341).
 */
const outcomeOf = (error: Error): ExecutionOutcome =>
  isExecutionCancelled(error) ? ExecutionOutcome.Cancelled : ExecutionOutcome.Failed;

/** Whose end it is: a shadow's is told apart from live work, whose series have no such label (#1665). */
const endedAs = ({ workflow, isShadow }: Pick<ExecutionEndEvent, "workflow" | "isShadow">) => ({
  workflow: workflow.name,
  ...(isShadow === true ? { is_shadow: "true" } : {}),
});

/** The counting observer on `meter`. */
export function metricsObserverOf(meter: Meter, models?: ModelMeters): ExecutionObserver {
  const takeovers = counterOf(meter, METRICS.takeovers);
  const handedOver = counterOf(meter, METRICS.handedOver);
  const ended = counterOf(meter, METRICS.executionsEnded);
  const compensations = counterOf(meter, METRICS.compensations);
  const held = counterOf(meter, METRICS.executionsHeld);
  const withheld = counterOf(meter, METRICS.toolAnswersWithheld);
  return {
    ...(models === undefined ? {} : modelHooksOf(models)),
    onExecutionPause: (event: ExecutionPauseEvent) => {
      if (event.isHeld === true && event.holdReason !== undefined)
        held.add(1, { workflow: event.workflow.name, reason: event.holdReason });
    },
    onToolAnswerWithheld: (event: ToolAnswerWithheldEvent) => {
      withheld.add(1, { workflow: event.workflow.name, tool: event.tool });
    },
    onExecutionLeaseTakeover: (event: ExecutionLeaseTakeoverEvent) => {
      takeovers.add(1, { reason: event.reason });
    },
    onStepHandedOver: (event: StepHandedOverEvent) => {
      handedOver.add(1, { reason: event.reason });
    },
    onExecutionEnd: (event: ExecutionEndEvent) => {
      ended.add(1, { ...endedAs(event), outcome: ExecutionOutcome.Finished });
    },
    onExecutionStop: (event: ExecutionStopEvent) => {
      ended.add(1, { ...endedAs(event), outcome: ExecutionOutcome.Stopped });
    },
    onExecutionCancel: (event: ExecutionCancelEvent) => {
      ended.add(1, { ...endedAs(event), outcome: ExecutionOutcome.Cancelled });
    },
    onExecutionError: (event: ExecutionErrorEvent) => {
      ended.add(1, { ...endedAs(event), outcome: outcomeOf(event.error) });
    },
    onCompensationEnd: (event: CompensationEndEvent) => {
      compensations.add(1, { workflow: event.workflow.name, outcome: event.status });
    },
  };
}

/**
 * The instance's tally of Unknown-cost entries on `meter` (#875): counted as a pass records them,
 * whatever the execution's end — a failed or cancelled one too; a failed read of the lost passes
 * counted apart, as its entries are not recorded. A counter that throws is a warning in `log`
 * (`metrics.unknown-cost-uncounted`), never the step's or the takeover's failure.
 */
export function unknownCostTallyOf(meter: Meter, log: FrameworkLog): UnknownCostTally {
  const recorded = counterOf(meter, METRICS.unknownCosts);
  const unrecorded = counterOf(meter, METRICS.unknownCostsUnrecorded);
  const add = (counter: Counter, count: number, workflow: string): void => {
    try {
      counter.add(count, { workflow });
    } catch (error) {
      const message = `an Unknown-cost count of workflow ${workflow} was not added: ${String(error)}`;
      log.warn("metrics.unknown-cost-uncounted", message);
    }
  };
  return {
    recorded: (workflow, count) => {
      if (count > 0) add(recorded, count, workflow);
    },
    unrecorded: (workflow) => {
      add(unrecorded, 1, workflow);
    },
  };
}

/** The hooks of the provider metrics (#1612): a breaker's change of state, a call's move down its chain. */
const modelHooksOf = (models: ModelMeters): ExecutionObserver => ({
  onCircuitStateChange: (event: CircuitStateChangeEvent) => {
    models.transition(event.provider, event.from, event.to);
  },
  onModelFallback: (event: ModelFallbackEvent) => {
    models.fallback({
      fromProvider: event.primaryProvider,
      toProvider: event.fallbackProvider,
      fromModel: event.primaryModel,
      toModel: event.fallbackModel,
      reason: event.reason,
    });
  },
});
