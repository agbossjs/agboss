import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { A2AIngressApp } from "../a2a-caller.js";
import type { ServedSkill } from "./a2a-skills.js";

/**
 * The task's root queued under its reserved id (#1614, ADR-0045): the same checks as a start, no lease, no step here. The id
 * was kept already when this is a resend of a message whose first accept got as far as queueing the root: it is queued,
 * and a second root is never made (`DuplicateExecutionId`, the lease store keeping every id once).
 */
export async function enqueuedTask(
  app: A2AIngressApp,
  sent: { readonly skill: ServedSkill; readonly input: unknown },
  options: object,
): Promise<void> {
  try {
    // the generated `ExecutionInputOf<Start>` is not known here: the enqueue checks the input at run time, as `execute` does
    await app.enqueue(sent.skill.start, sent.input as never, ...([options] as [never]));
  } catch (error) {
    if (!(error instanceof ExecutionError.DuplicateExecutionId)) throw error;
  }
}
