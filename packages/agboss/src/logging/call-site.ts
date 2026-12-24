import {
  currentFrame,
  executionsFromRootOf,
  rootFactsOf,
  type Frame,
} from "../flow/context/frame.js";
import type { FrameTrace } from "../flow/context/frame-trace.js";
import type { ApplicationContext } from "../flow/context/application-context.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { Clock } from "../infrastructure/clock.js";
import type { LogPlace } from "../infrastructure/logger.js";
import { BuildStatus, type StartedBuild } from "../manifest/build-status.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import { PiiPolicySet } from "../pii/policy-set.js";
import type { HideOwn } from "../pii/known-records.js";
import type { TreeRules } from "../pii/tree-rules.js";
import type { LogHides } from "./log-payload.js";
import { sensitiveValuesOf } from "../pii/sensitive-values.js";
import { traceIdOfRoot } from "../tracing/w3c-trace-context.js";
import { otelSeam } from "./otel-logs.js";

/**
 * Where and when a log call was made (#1610), read at the call and never later: the step's execution tree,
 * node and lease, the trace it runs in, the instance and its build, the mask of its workflow chain and
 * the execution's `sensitive` context values. An entry says the step it was logged in, however late its
 * mask answers.
 */

/** What a call site is read from: the instance's own parts. */
export interface CallSiteParts {
  readonly clock: Clock;
  readonly application: ApplicationContext;
  readonly build?: StartedBuild | undefined;
  /** The mask outside any step: the union of every policy of the application and its workflows (fail closed). */
  readonly mask: ObservabilityMask;
  readonly contexts: RuntimeContexts;
  /** What hides the `sensitive` fields of a workflow's tree (#1763). */
  readonly rulesOf?: ((workflow: string) => TreeRules | undefined) | undefined;
  /** The root the sensitive values' tokens are made under. */
  readonly fieldKey: string;
}

/** Where and when a log call was made. */
export interface CallSite {
  readonly time: Date;
  readonly place: LogPlace;
  readonly mask: ObservabilityMask;
  /** The step's `sensitive` context values, masked wherever they appear. */
  readonly sensitive: PiiPolicySet | undefined;
  /** What hides the `sensitive` fields of the step's workflows by name, and the values the step was given (#1763). */
  readonly hides: LogHides | undefined;
}

/** The step's place, from its frame. */
function placeOfFrame(frame: Frame): LogPlace {
  const { execution, step } = frame;
  const { lease } = execution;
  const parent = execution.parent?.execution.executionId;
  const leaseToken = lease === undefined || lease.isYielded ? undefined : lease.token;
  return {
    tenantId: execution.tenant.tenantId,
    rootExecutionId: rootFactsOf(execution).executionId,
    ...(parent === undefined ? {} : { parentExecutionId: parent }),
    executionId: execution.executionId,
    threadId: execution.threadId,
    workflow: execution.workflow.name,
    nodeId: step.nodeId,
    visitNumber: step.visitNumber,
    ...(step.callId === undefined ? {} : { callId: step.callId }),
    ...(step.itemIndex === undefined ? {} : { itemIndex: step.itemIndex }),
    copyNumber: step.copyNumber,
    ...(leaseToken === undefined ? {} : { leaseToken }),
  };
}

/** A trace context only when it is a W3C one: 32 hex that is not all zeros, 16 hex that is not. */
function validTraceOf(trace: FrameTrace | undefined): FrameTrace | undefined {
  if (trace === undefined) return undefined;
  const { traceId, spanId } = trace;
  const isHex = /^[0-9a-f]{32}$/.test(traceId) && /^[0-9a-f]{16}$/.test(spanId);
  return isHex && !/^0+$/.test(traceId) && !/^0+$/.test(spanId) ? trace : undefined;
}

/** The step's own span: none where its trace is only derived from the tree's root for a call's `traceparent` (#1611). */
function ownTraceOf({ trace, execution }: Frame): FrameTrace | undefined {
  const valid = validTraceOf(trace);
  return valid?.traceId === traceIdOfRoot(rootFactsOf(execution).executionId) ? undefined : valid;
}

const isSameSpan = (one: FrameTrace | undefined, other: FrameTrace | undefined): boolean =>
  one?.traceId === other?.traceId && one?.spanId === other?.spanId;

/**
 * The trace a call belongs to (#1609): the span active at the call when it was opened inside the frame, else the
 * step's own — a parallel branch's is not the active one — else the active one.
 */
export function traceOf(frame: Frame): LogPlace {
  const active = validTraceOf(otelSeam.activeTrace?.());
  const inside = isSameSpan(active, frame.activeAtOpen) ? undefined : active;
  const trace = inside ?? ownTraceOf(frame) ?? active;
  return trace === undefined
    ? {}
    : { traceId: trace.traceId, spanId: trace.spanId, traceFlags: trace.traceFlags };
}

/** The open frame of the current step; none outside a step or once its frame closed. */
export function openFrame(): Frame | undefined {
  const frame = currentFrame();
  return frame === undefined || frame.isClosed() ? undefined : frame;
}

/** The place of the open frame with its trace; empty outside a step. */
export const framePlaceOf = (frame: Frame | undefined): LogPlace =>
  frame === undefined ? {} : { ...placeOfFrame(frame), ...traceOf(frame) };

/** The instance's own place: its id, and its build when the build is attested. */
export function identityOf(parts: Pick<CallSiteParts, "application" | "build">): LogPlace {
  const { build, application } = parts;
  return {
    instanceId: application.instanceId,
    ...(build?.status === BuildStatus.Attested && build.buildId !== undefined
      ? { buildId: build.buildId }
      : {}),
  };
}

/** The `sensitive` values of the step's tenant and execution contexts, as a set that masks them. */
function sensitiveSetOf(parts: CallSiteParts, frame: Frame | undefined): PiiPolicySet | undefined {
  if (frame === undefined) return undefined;
  const values = sensitiveValuesOf([
    {
      type: parts.contexts.tenantContext,
      values: Object.fromEntries(Object.entries(frame.execution.tenant)),
    },
    {
      type: parts.contexts.executionContext,
      values: frame.execution.values,
    },
  ]);
  return new PiiPolicySet([], parts.fieldKey).withValues(values);
}

const through =
  (hides: readonly HideOwn[]): HideOwn =>
  (value) =>
    hides.reduce<unknown>((shown, hide) => hide(shown), value);

/** What hides the `sensitive` fields of the workflows from the frame's root down to its own, and what its step was given. */
function hidesOf({ rulesOf }: CallSiteParts, frame: Frame | undefined): LogHides | undefined {
  if (frame === undefined || rulesOf === undefined) return undefined;
  const { services, execution } = frame;
  const names = new Set(executionsFromRootOf(execution).map(({ workflow }) => workflow.name));
  const rules = [...names].flatMap((name) => rulesOf(name) ?? []);
  return {
    named: through(rules.map(({ named }) => named)),
    // read when an entry is hidden: an input that cannot be read fails the entry, never the step's call
    known: () => {
      const { tenant, values } = execution;
      const given = [services.input?.(), services.held?.(), tenant, values];
      return through(rules.map(({ known }) => known(given)));
    },
  };
}

/** Where and when a log call is made now. */
export function callSiteOf(parts: CallSiteParts): CallSite {
  const frame = openFrame();
  return {
    time: parts.clock.now(),
    place: framePlaceOf(frame),
    mask: frame?.execution.observability ?? parts.mask,
    sensitive: sensitiveSetOf(parts, frame),
    hides: hidesOf(parts, frame),
  };
}
