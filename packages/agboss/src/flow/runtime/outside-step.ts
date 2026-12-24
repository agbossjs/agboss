import { AsyncLocalStorage } from "node:async_hooks";
import { outsideStepLocals, StepLocal } from "../../core/step-local.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import { currentFrame, rootFactsOf } from "../context/frame.js";
import { asRootRun } from "./child-thread.js";

/** Work of an execution tree that a call may come from: a step, or a pass of the tree. */
interface Asker {
  readonly tree: ExecutionTree;
  readonly isOpen: () => boolean;
}

/** The pass the code is in (#1894): what an observer's hook outside every step belongs to. */
const passes = new StepLocal<Asker>();

/** Who waits for the call the code is in, the nearest first. */
const askers = new AsyncLocalStorage<readonly Asker[]>();

/** `pass` of `tree`, which holds its lease until `pass` settles. */
export async function inPassOf<T>(tree: ExecutionTree, pass: () => Promise<T>): Promise<T> {
  let isOpen = true;
  try {
    return await passes.run({ tree, isOpen: () => isOpen }, pass);
  } finally {
    isOpen = false;
  }
}

/** The step the code is in, or left behind by; outside every step, the pass. */
function currentAsker(): Asker | undefined {
  const frame = currentFrame();
  if (frame === undefined) return passes.getStore();
  const { executionId, tenant } = rootFactsOf(frame.execution);
  return {
    tree: { tenantId: tenant.tenantId, rootExecutionId: executionId },
    isOpen: () => !frame.isClosed(),
  };
}

const openAskers = (): readonly Asker[] =>
  [currentAsker(), ...(askers.getStore() ?? [])].filter(
    (one): one is Asker => one?.isOpen() === true,
  );

/**
 * The trees the running code belongs to (#1857, #1894): the one whose step or pass it is in, and each whose step or pass
 * called the application for that one. What an ended step left behind belongs to none: nobody waits for it.
 */
export const askingTrees = (): readonly ExecutionTree[] => openAskers().map(({ tree }) => tree);

/**
 * `work` as if no step had asked for it (#1894): a call of the application from inside a step, or from an observer's hook,
 * does what it does from outside. A pass it starts would else take over the caller's LangGraph run, find no checkpoint of
 * its own there and fail, and its store calls would count under the caller's lease. Who asked is still known
 * (`askingTrees`). Work that belongs to no call at all, such as a worker's claim, is another matter: `inNobodysCall`
 * (#1865).
 */
export const outsideStep = <T>(work: () => Promise<T>): Promise<T> =>
  askers.run(openAskers(), () => outsideStepLocals(() => asRootRun(work)));
