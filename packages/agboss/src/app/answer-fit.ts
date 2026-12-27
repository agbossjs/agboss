import { livePausesOf } from "../run/waiting-pauses.js";
import { misfitOf } from "../channels/answer-fit.js";
import { answerValidatorOf } from "../channels/decision.js";
import { PauseStatus, type PauseRecord } from "../infrastructure/pause-record.js";
import { systemClock } from "../infrastructure/clock.js";
import { isDeadlineDue } from "../infrastructure/instants.js";
import type { TreeResume } from "../run/resume-map.js";
import type { AppDeps } from "./app-deps.js";
import { treeMissingInputAnswersOf, treeQuestionAnswersOf, treeToolsOf } from "./child-deps.js";
import { untakenNow, type KeptAnswers } from "./kept-answers.js";
import { LeftAnswerWarnings } from "./left-answer-warnings.js";
import { treeResumeNow, type TreeRun } from "./tree-resume.js";

/**
 * Whether this build can use the answers recorded for a tree (#1614). In a rolling deployment the build that accepted an answer and the
 * one that takes it may differ: an answer that does not fit the taker's form is never taken by it, nor is any other of the tree — the tree
 * stays `running`, for a build whose form it fits. The person who answered is not refused: the older build may be gone tomorrow.
 */
export interface AnswerFit {
  /** Whether the tree has an answer to take that does not fit: a look before the tree's lease, which spares the take. */
  readonly isLeft: (tree: TreeRun) => Promise<boolean>;
  /** The same of the answers a pass is about to take, under the lease; tells of each that does not fit. */
  readonly isAnyLeft: (resume: TreeResume) => boolean;
  /** The same of the answers handed down to a child this instance is about to run: `pauseIds`, at every depth below it. */
  readonly isLeftOf: (tree: TreeRun, pauseIds: readonly string[]) => Promise<boolean>;
  /** A pass came to rest with answers this build can use, and no worker of a child took them: the tree is left until one does. */
  readonly leftBelow: (tree: TreeRun) => Promise<void>;
}

/** What an instance remembers of the trees with a kept child: past so many it forgets them all, and looks once more. */
const REMEMBERED = 10_000;

const isUntaken = ({ status }: PauseRecord): boolean => status === PauseStatus.Resolved;

/** Whether a question's deadline passed with no answer: the tree's holder has its expiry to do. */
const isPendingDue = ({ status, expiresAt }: PauseRecord, now: Date): boolean =>
  status === PauseStatus.Pending && isDeadlineDue(expiresAt, now);

/** The answers this build can use and no worker of a child took, by execution. */
class LeftBelow {
  readonly #byExecution = new Map<string, ReadonlySet<string>>();

  constructor(
    private readonly deps: AppDeps,
    private readonly warnings: LeftAnswerWarnings,
  ) {}

  readonly add: AnswerFit["leftBelow"] = async (tree) => {
    const { kept } = await untakenNow(this.deps, tree);
    // a worker took them all since the pass rested: the tree goes on with the child's end
    if (kept.pauses.length === 0) return;
    if (this.#byExecution.size >= REMEMBERED) this.#byExecution.clear();
    this.#byExecution.set(tree.runId, kept.pauseIds);
    this.#tell(kept);
  };

  #tell({ pauses }: KeptAnswers): void {
    const why =
      "is taken by no worker: its child waits in the queue for a worker of this build, whose form takes the answer";
    for (const pause of pauses) this.warnings.tell(pause, why);
  }

  /**
   * Whether a new pass could only hand the same answers down to nobody again. Not when the tree has something else to do: an answer to
   * another question, another question's deadline, or a kept child that a worker claimed.
   */
  async isUnchanged(tree: TreeRun, pauses: readonly PauseRecord[]): Promise<boolean> {
    const left = this.#byExecution.get(tree.runId);
    if (left === undefined) return false;
    if (!pauses.some((pause) => isPendingDue(pause, businessNowOf(this.deps)))) {
      const { resume, kept } = await untakenNow(this.deps, tree, true);
      const isWaiting = (id: string): boolean => left.has(id) && kept.pauseIds.has(id);
      if (resume?.pauseIds.every(isWaiting) === true) {
        this.#tell(kept);
        return true;
      }
    }
    this.#byExecution.delete(tree.runId);
    return false;
  }
}

/** Now by the clock the pauses' deadlines are read with. */
const businessNowOf = ({ businessClock, clock }: Pick<AppDeps, "businessClock" | "clock">): Date =>
  (businessClock ?? clock ?? systemClock).now();

/** Why an answer does not fit this build's form; `undefined` for one that does. */
function misfitOfBuild(deps: AppDeps): (pause: PauseRecord) => string | undefined {
  const checks = {
    tools: treeToolsOf(deps),
    questions: treeQuestionAnswersOf(deps),
    missingInputs: treeMissingInputAnswersOf(deps),
  };
  return (pause) =>
    pause.answer === undefined
      ? undefined
      : misfitOf(pause.answer.decision, (decision) => answerValidatorOf(pause, checks)(decision));
}

/** `onLeft`: counts a pause whose answer is left, once per pause on this instance; the log warns of it again every hour. */
export function answerFitOf(deps: AppDeps, onLeft: (() => void) | undefined): AnswerFit {
  const misfit = misfitOfBuild(deps);
  const warnings = new LeftAnswerWarnings(deps.log, deps.clock ?? systemClock, onLeft);
  const below = new LeftBelow(deps, warnings);
  const isLeftAmong = (pauses: readonly PauseRecord[]): boolean => {
    let isAny = false;
    for (const pause of pauses) {
      const why = misfit(pause);
      if (why === undefined) continue;
      isAny = true;
      const text = `does not fit this build's form, and is left to an instance of a build that accepts it: ${why}`;
      warnings.tell(pause, text);
    }
    return isAny;
  };
  const pausesOf = async (tree: TreeRun): Promise<readonly PauseRecord[]> =>
    // Stryker disable next-line ArrayDeclaration: equivalent: a string sentinel fails isUntaken and has no matching pauseId
    (await deps.pause?.pauses.findAllByTenantIdAndRootExecutionId(tree.tenantId, tree.runId)) ?? [];
  return {
    isAnyLeft: (resume) => isLeftAmong(resume.taken),
    isLeftOf: async (tree, pauseIds) => {
      if (pauseIds.length === 0) return false;
      const pauses = await pausesOf(tree);
      return isLeftAmong(livePausesOf(pauses, pauseIds).filter(isUntaken));
    },
    leftBelow: below.add,
    isLeft: async (tree) => {
      const pauses = await pausesOf(tree);
      for (const pause of pauses) if (!isUntaken(pause)) warnings.forget(pause.pauseId);
      if (await below.isUnchanged(tree, pauses)) return true;
      if (!pauses.some((pause) => isUntaken(pause) && misfit(pause) !== undefined)) return false;
      // an answer of a withdrawn branch is no answer to take: only the waiting interrupts say which are
      const resume = await treeResumeNow(deps, tree);
      return resume !== undefined && isLeftAmong(resume.taken);
    },
  };
}
