import type { Script } from "./program.js";

/**
 * #1456: what the runtime's scripted components consult and write: one run at a time (the soundness
 * tests run runs one after another). An action logs what it read — per field, whether a value arrived.
 */

export interface VisitLog {
  readonly node: string;
  /** slot → a value arrived; the fields an action declared, in order. */
  readonly saw: Readonly<Record<string, boolean>>;
}

export interface RunState {
  script: Script;
  log: VisitLog[];
}

export const runState: RunState = { script: { routes: {}, fails: [] }, log: [] };

export function resetRun(script: Script): void {
  runState.script = script;
  runState.log = [];
}
