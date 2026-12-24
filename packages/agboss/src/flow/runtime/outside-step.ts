import { AsyncLocalStorage } from "node:async_hooks";
import { outsideStepLocals } from "../../core/step-local.js";
import { currentFrame, type Frame } from "../context/frame.js";
import { asRootRun } from "./child-thread.js";

/** The open steps that wait for the call the code is in, the nearest first. */
const askers = new AsyncLocalStorage<readonly Frame[]>();

/**
 * The open steps the running code belongs to (#1857, #1894): the step it is in, and each step that called the application
 * for the execution that step belongs to. A step that ended is none: what it left behind keeps nobody waiting.
 */
export function askingFrames(): readonly Frame[] {
  const open = (askers.getStore() ?? []).filter((frame) => !frame.isClosed());
  const frame = currentFrame();
  return frame === undefined || frame.isClosed() ? open : [frame, ...open];
}

/**
 * `work` as if no step had asked for it (#1894): a call of the application from inside a step does what it does from
 * outside. A pass it starts would else take over the step's LangGraph run, find no checkpoint of its own there and fail,
 * and its store calls would count under the step's lease. Which steps asked is still known (`askingFrames`).
 * Work that belongs to no call at all, such as a worker's claim, is another matter: `inNobodysCall` (#1865).
 */
export function outsideStep<T>(work: () => Promise<T>): Promise<T> {
  if (currentFrame() === undefined) return work();
  return askers.run(askingFrames(), () => outsideStepLocals(() => asRootRun(work)));
}
