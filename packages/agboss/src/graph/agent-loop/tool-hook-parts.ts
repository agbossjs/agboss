import { holdErrorOf } from "../../app/hold-reason.js";
import { handedOverOf, recordedHandOver } from "../../app/handed-over.js";
import { HandOverSite } from "../../infrastructure/execution-audit-log.repository.js";
import { bareRecordOf, ComponentKind } from "../../flow/runtime/records.js";
import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import type { DtoClass } from "../../dto/types.js";
import { withToolType, type ToolCallContext } from "../../tool-interceptors/decision.js";
import type { RuntimeToolInterceptor } from "../../tool-interceptors/runtime.js";
import type { AnyTool } from "../../tools/index.js";
import type { InterceptedCallScope } from "./tool-interception.js";

/**
 * What every hook of a call's interceptor chain shares (#384, #1295, #1527): the call's site and the
 * context a catch-all reads, an interceptor's method by name, and its failure wrapped with its name.
 */

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A failure of one interceptor: what the step's error carries. */
export class InterceptorFailure extends Error {
  override name = "InterceptorFailure";

  constructor(
    readonly interceptor: string,
    readonly error: unknown,
  ) {
    super(messageOf(error));
  }
}

/** One interceptor's method, its failure wrapped with its name. */
export async function called(
  interceptor: RuntimeToolInterceptor,
  work: () => unknown,
): Promise<unknown> {
  try {
    return await work();
  } catch (error) {
    // a fenced write of an interceptor (#471) is a hand-over, never the interceptor's failure
    const handedOver = handedOverOf(error, undefined);
    if (handedOver !== undefined) throw recordedHandOver(handedOver, HandOverSite.ToolInterceptor);
    // a hold (#1763) is the execution's, not the interceptor's failure
    if (holdErrorOf(error) !== undefined) throw error;
    throw new InterceptorFailure(interceptor.name, error);
  }
}

/** The tool a chain is for, as its DTOs: what a target-bound method is given hydrated. */
export interface CallSite {
  readonly tool: AnyTool;
  readonly scope: InterceptedCallScope;
  readonly type: Class | undefined;
}

export const dtosOf = (type: Class | undefined): { input?: DtoClass; output?: DtoClass } => {
  const component = type === undefined ? undefined : componentOf(type);
  return component?.kind === "tool"
    ? { input: component.meta.input, output: component.meta.output }
    : {};
};

/** The context a catch-all hook reads. */
export const contextOf = (site: CallSite, input: unknown): ToolCallContext =>
  withToolType(
    {
      tool: bareRecordOf(site.tool.name, ComponentKind.Tool),
      agent: bareRecordOf(site.scope.agent, ComponentKind.Agent),
      callId: site.scope.callId,
      input,
    },
    site.type,
  );

/** The method of an instance by name. */
export const methodOf = (instance: object, name: string): ((...args: unknown[]) => unknown) =>
  (Reflect.get(instance, name) as (...args: unknown[]) => unknown).bind(instance);
