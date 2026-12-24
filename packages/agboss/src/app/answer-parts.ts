import type { Clock } from "../infrastructure/clock.js";
import type { PauseAnswerLog } from "../infrastructure/pause-answer-log.js";
import { permitsOf, verifiesOf } from "./answer-target.js";
import type { AppDeps } from "./app-deps.js";
import { lazyReplyAnswering, type AnswerParts } from "./resume.js";

/** What recording an answer reads from the workflow's deps: its replies, its clock, its log and its targets' `permitAnswer`. */
export const answerPartsOf = (
  deps: AppDeps,
  clock: Clock,
  answers: PauseAnswerLog,
): Pick<AnswerParts, "replies" | "clock" | "answers" | "permits" | "verifies"> => ({
  replies: lazyReplyAnswering(deps),
  clock,
  answers,
  permits: permitsOf(deps),
  verifies: verifiesOf(deps),
});
