import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { itemBoundOf } from "../analyse/flow-graph.js";
import type { FrameSpec } from "../context/frame.js";
import { reportTruncation } from "./launch/launch-report.js";
import { reportOutdating } from "./outdating-report.js";
import type { ExecutionStateType } from "./state.js";
import type { Succeeded, VisitDeps } from "./visit.js";

/** What a visit's write outdated and a launch's truncation, told to the observers (#271, #273). */
export async function reportedWrite(
  done: Succeeded,
  state: ExecutionStateType,
  at: {
    config: RunnableConfig | undefined;
    frame: FrameSpec;
    deps: VisitDeps;
  },
): Promise<void> {
  const { write, launched } = done;
  const { config, frame, deps } = at;
  const outdatedSoFar = [...state.outdatedValues, ...write.outdated];
  await reportOutdating(write.cascades, {
    observer: deps.observer,
    config,
    ...frame,
    outdatedSoFar,
  });
  if (launched === undefined) return;
  const reportSite = { observer: deps.observer, config, frame };
  await reportTruncation(reportSite, launched.ticket, itemBoundOf(launched.launch.launch));
}
