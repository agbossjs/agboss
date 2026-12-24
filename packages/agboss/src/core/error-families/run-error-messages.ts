import { KEY_TEXT_RULE_TEXT, type KeyTextRule } from "../key-text-rule.js";
import type { CompensationRecord } from "../../flow/compensation.js";
import type { ResumeVersions } from "../../run/resume-guard.js";

/** The sentences of the `ExecutionError` variants that are made of their facts: never of a stored or model text. */

/** What `ExecutionError.InvalidThreadId` says: the rule it breaks — never the id. */
export const invalidThreadIdMessageOf = (facts: Partial<{ readonly rule: KeyTextRule }>): string =>
  facts.rule === undefined
    ? "the thread id is not a key"
    : `Not a thread id (${facts.rule}): ${KEY_TEXT_RULE_TEXT[facts.rule]}`;

/** What `ExecutionError.ThreadIdsExhausted` says: the generator and the tries, never an id. */
export const threadIdsExhaustedMessageOf = (
  facts: Partial<{ readonly generator: string; readonly tries: number }>,
): string =>
  `${facts.generator ?? "the IdGenerator"}.newThreadId() minted ${String(facts.tries ?? 0)} ids in a row that are threads the tenant has — an IdGenerator never repeats an id over the life of the application's stores`;

/** What `ExecutionError.DuplicateExecutionId` says: the generator, never the id. */
export const duplicateExecutionIdMessageOf = (
  facts: Partial<{ readonly generator: string }>,
): string =>
  `${facts.generator ?? "the IdGenerator"}.newExecutionId() minted an execution id another execution already has — an IdGenerator never repeats an id over the life of the application's stores`;

const shortHash = (hash: string): string => hash.slice(0, 12);

const versionsLabel = ({ workflowVersion, configHash }: ResumeVersions): string =>
  `${workflowVersion} (config ${shortHash(configHash)})`;

/** The facts the message of `ExecutionError.IncompatibleResume` is made of. */
type IncompatibleResumeFacts = Partial<{
  readonly threadId: string;
  readonly paused: ResumeVersions;
  readonly current: ResumeVersions;
  readonly problems: readonly string[];
  readonly isAnswerRecorded: true;
}>;

const incompatibleOf = (facts: IncompatibleResumeFacts): string =>
  facts.paused === undefined || facts.current === undefined
    ? "the execution cannot be resumed by this version"
    : facts.problems !== undefined && facts.problems.length > 0
      ? `[resume.incompatible] thread "${facts.threadId ?? ""}" paused under ${versionsLabel(facts.paused)} cannot continue under ${versionsLabel(facts.current)}: ${facts.problems.join("; ")} — deploy a build that can continue it, or register WorkflowSettings.builder().onIncompatibleResume(…) to resume it anyway`
      : `[resume.incompatible] thread "${facts.threadId ?? ""}" paused under ${versionsLabel(facts.paused)}, ` +
        `this app runs ${versionsLabel(facts.current)} — register ` +
        `WorkflowSettings.builder().onIncompatibleResume(…) to resume it anyway ` +
        `(limits, ttl and provider fallback settings are not part of the config, so a profile that only tunes them never causes this)`;

/** What `ExecutionError.IncompatibleResume` says: the two versions, the way out, and whether the answer is kept. */
export const incompatibleResumeMessageOf = (facts: IncompatibleResumeFacts): string =>
  facts.isAnswerRecorded === true
    ? `${incompatibleOf(facts)}; the answer is recorded: do not send it again, a build that can continue the execution goes on with it`
    : incompatibleOf(facts);

/** What `ExecutionError.InvalidMintedId` says: the generator, the method and the rule, never the id. */
export const invalidMintedIdMessageOf = (
  facts: Partial<{
    readonly generator: string;
    readonly method: "newThreadId" | "newExecutionId";
    readonly rule: KeyTextRule;
  }>,
): string =>
  facts.rule === undefined
    ? "an id the IdGenerator minted is not a key"
    : `${facts.generator ?? "the IdGenerator"}.${facts.method ?? "newExecutionId"}() minted an id that is no key (${facts.rule}): ${KEY_TEXT_RULE_TEXT[facts.rule]} — fix the IdGenerator`;

/** What `ExecutionError.CompensationFailed` says: each undo that threw, and that the others ran. */
export const compensationFailedMessageOf = (
  facts: Partial<{ readonly failures: readonly CompensationRecord[] }>,
): string => {
  const undone = (facts.failures ?? []).map(
    (f) =>
      `${f.compensator.name} (compensates ${f.compensated.component.name}): ${f.error?.message ?? "failed"}`,
  );
  return undone.length === 0
    ? "an automatic undo failed"
    : `An automatic undo failed — ${undone.join("; ")}; the others ran`;
};

/** What `ExecutionError.Erased` says: the write refused because its tree was erased — nothing written or sent. */
export const erasedMessageOf = (
  facts: Partial<{ readonly effect: string; readonly rootExecutionId: string }>,
): string =>
  facts.effect === undefined || facts.rootExecutionId === undefined
    ? "the execution was erased and its writes are refused"
    : `"${facts.effect}" of execution ${facts.rootExecutionId} was refused: its tree was erased — nothing was written or sent`;

/** What `ExecutionError.CancelFenced` says: the write refused after its tree's cancel — nothing written or sent. */
export const cancelFencedMessageOf = (
  facts: Partial<{ readonly effect: string; readonly rootExecutionId: string }>,
): string =>
  facts.effect === undefined || facts.rootExecutionId === undefined
    ? "the execution was cancelled and its writes are fenced"
    : `"${facts.effect}" of execution ${facts.rootExecutionId} was refused: its tree's cancel was requested — nothing was written or sent`;

/** What `ExecutionError.RoleForbidden` says (#1614): the role and the call that takes the work in instead. */
export const roleForbiddenMessageOf = (
  facts: Partial<{
    readonly role: string;
    readonly operation: "execute" | "simulate" | "resume" | "unpause";
  }>,
): string => {
  const operation = facts.operation ?? "execute";
  if (operation === "unpause")
    return `app.unpause() cannot run on an instance with role "${facts.role ?? "ingress"}": lifting a freeze continues the execution, which needs a worker or api instance`;
  if (operation === "simulate")
    return `app.simulate() cannot run on an instance with role "${facts.role ?? "ingress"}": a dry run runs the execution in this process, which needs a worker or api instance`;
  const instead = operation === "execute" ? "enqueue" : "enqueueResume";
  return `app.${operation}() cannot run on an instance with role "${facts.role ?? "ingress"}": use app.${instead}() or start a worker/api instance`;
};
