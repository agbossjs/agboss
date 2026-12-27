import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import type { LateWriteSource } from "./pass-wait-helpers.js";
import type { PassWait } from "./pass-wait.js";

/**
 * RunnableConfig attachment, late-write capture, and post-graph settling helpers for
 * {@link PassWait} (#1852).
 */

export const PASS_WAIT_KEY = "agbossPassWait";

export const withPassWait = (
  config: RunnableConfig,
  passWait: PassWait | undefined,
): RunnableConfig =>
  passWait === undefined
    ? config
    : { ...config, configurable: { ...config.configurable, [PASS_WAIT_KEY]: passWait } };

export const passWaitOf = (config: RunnableConfig | undefined): PassWait | undefined => {
  const found: unknown = config?.configurable?.[PASS_WAIT_KEY];
  return found !== null && typeof found === "object" && "settle" in found && "isClosing" in found
    ? (found as PassWait)
    : undefined;
};

export function captureLateWrite<TUpdate>(
  config: RunnableConfig | undefined,
  lateWrite: LateWriteSource | undefined,
  nodeName: string,
  update: TUpdate,
): TUpdate {
  const wait = passWaitOf(config);
  if (
    wait === undefined ||
    lateWrite === undefined ||
    // Stryker disable next-line ConditionalExpression: equivalent: wait === undefined already returned for undefined config
    config === undefined ||
    (!wait.isClosing && config.signal?.aborted !== true)
  )
    return update;
  const graph = lateWrite.graph();
  if (graph !== undefined)
    wait.capture({ graph, saver: lateWrite.saver, nodeName, update, config });
  return update;
}

export async function settledAfterGraph<T>(
  config: RunnableConfig | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const wait = passWaitOf(config);
  try {
    return await work();
  } finally {
    if (wait !== undefined) await wait.settle();
  }
}
