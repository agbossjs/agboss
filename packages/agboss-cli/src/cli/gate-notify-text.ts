import type { CommandOutcome } from "./context.js";
import { EXIT_CODES } from "./errors.js";
import type { GatesPolicy, Trigger } from "./gates-policy.js";

/**
 * Who is told of a failed gate (#726): `notify: { channel, dedupeBy }` on a gate of `gates.yaml`. On GitHub one issue per
 * gate and suite (`dedupeBy: gate-and-suite`, the default) stays open — found by its label and a fingerprint marker in its
 * body, commented on by every later failure while open, opened once when none is; Slack and Telegram get one message per
 * failure. An inconclusive run (exit 8: a cap, a judge, a hidden set) is never told as a regression or a drift. The
 * credentials are the trusted process's variables, never the project's `.env` nor `gates.yaml`. A notification that
 * cannot be sent is a warning: the gate's own verdict and exit code stand as they are.
 */

export type NotifyLines = NonNullable<
  NonNullable<NonNullable<GatesPolicy["gates"]>[Trigger]>["notify"]
>;

/** What a failure is told as: its gate, what failed, the exit code and the code, the subjects it is about. */
export interface GateNotice {
  readonly trigger: Trigger;
  readonly failedStage: string;
  readonly exitCode: number;
  readonly code: string;
  readonly message: string;
  /** The suites that regressed, else the stage that failed: one open issue each. */
  readonly subjects: readonly string[];
  /** The CI run that failed, when CI says. */
  readonly runUrl?: string;
}

/** What was sent, for `result.notified`. */
export interface NoticeSent {
  readonly channel: NotifyLines["channel"];
  readonly opened: readonly string[];
  readonly commented: readonly string[];
  readonly messages: number;
}

/** The suites a failure is about: the regressed ones of the eval stage or of the model switch, else none. */
function suitesOf(result: Record<string, unknown>): readonly string[] {
  const drift = (result.drift as readonly { suite: string }[] | undefined) ?? [];
  const switched = result.modelSwitch as
    | {
        matrix?: {
          comparisons: readonly { suite: string; comparison: { regressed: readonly string[] } }[];
        };
      }
    | undefined;
  const regressed = (switched?.matrix?.comparisons ?? [])
    .filter((one) => one.comparison.regressed.length > 0)
    .map((one) => one.suite);
  return [...new Set([...drift.map((one) => one.suite), ...regressed])].sort();
}

/** The notice of a failed outcome; none for a passed one or an inconclusive run. */
export function noticeOf(
  trigger: Trigger,
  outcome: CommandOutcome,
  env: NodeJS.ProcessEnv,
): GateNotice | undefined {
  const { failure } = outcome;
  if (failure === undefined || failure.kind === "eval-blocked") return undefined;
  const result = (outcome.result ?? {}) as Record<string, unknown>;
  const failedStage = typeof result.failedStage === "string" ? result.failedStage : "gate";
  const suites = suitesOf(result);
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: run } = env;
  return {
    trigger,
    failedStage,
    exitCode: EXIT_CODES[failure.kind],
    code: failure.code,
    message: failure.message,
    subjects: suites.length > 0 ? suites : [failedStage],
    ...(server === undefined || repository === undefined || run === undefined
      ? {}
      : { runUrl: `${server}/${repository}/actions/runs/${run}` }),
  };
}

/** A schedule's failure is a suspected drift; any other gate's, a gate failure. */
const familyOf = (trigger: Trigger): "drift" | "gate" =>
  trigger === "schedule" ? "drift" : "gate";

/** The label of the issues of a family. */
export const labelOf = (trigger: Trigger): string => `agboss:${familyOf(trigger)}`;

/** `<!-- agboss-drift:schedule:support-eval-suite -->`: what finds the open issue of a gate and a subject again. */
export const markerOf = (trigger: Trigger, subject: string): string =>
  `<!-- agboss-${familyOf(trigger)}:${trigger}:${subject} -->`;

/** The text of a notice, the same on every channel: no model output, no input, no secret. */
export function noticeText(notice: GateNotice, subject: string): string {
  return [
    `agboss gate run ${notice.trigger} failed at ${notice.failedStage} (exit ${String(notice.exitCode)}, ${notice.code}) — ${subject}`,
    notice.message,
    ...(notice.runUrl === undefined ? [] : [notice.runUrl]),
  ].join("\n\n");
}
