import type { ExecutionOutput } from "../../../src/app/execution-output.js";
import type { WorkflowFixtures } from "../../../src/testing/test-with.js";
import { callTool, replyWith } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import {
  NoteDto,
  ResearchAgent,
  SteerGate,
  steerSeen,
  SteerStart,
  SummaryAgent,
} from "./steer.workflow.js";

/** #1529: the steps the steer tests share — the scripts, a gate that parks, a resolver of the gate's start. */

/** Resolves with the thread once the research agent's gate step began. */
export const begun = (): Promise<string> =>
  new Promise<string>((resolve) => {
    steerSeen.started = resolve;
  });

/** Scripts the research agent (the gate, then an answer) and, for a tree that finishes, the summary agent. */
export function scripted(mockModel: WorkflowFixtures["mockModel"], finishes = true): void {
  mockModel(ResearchAgent).thenReturn(
    callTool(SteerGate, { text: "a" }),
    replyWith(NoteDto, { text: "found" }),
  );
  if (finishes) mockModel(SummaryAgent).thenReturn(replyWith(NoteDto, { text: "- summary" }));
}

/** An execution parked by `app.pause` while its research agent waits at the gate: it parks once its step ends. */
export async function parkedAtGate(
  app: WorkflowFixtures["app"],
): Promise<{ thread: string; parked: ExecutionOutput }> {
  const started = begun();
  const run = execute(app, SteerStart, { text: "research it" });
  const thread = await started;
  await app.pause(thread);
  steerSeen.open?.();
  return { thread, parked: await run };
}
