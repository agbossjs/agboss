import { ValidationError } from "../core/error-families/effect-errors.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";

/**
 * Whether the core refused an answer, or only could not check it. A `PermissionDenied` or an `UninterpretableReply` with a cause
 * is a hook, a directory or an interpreter that failed: it says nothing about the person or the text, so the same answer is
 * taken again later and never told as refused. A value that does not fit is a verdict: its cause is the validation's own.
 */
const isUnchecked = ({ cause }: Error): boolean =>
  cause !== undefined && !(cause instanceof ValidationError.DtoInvalid);

/** The pause's target, channel or what it verifies is another build's: who may answer is unknown on this one, and known there. */
export class OtherBuildError extends TypeError {}

/** This person may not answer the pause. */
export const isPersonRefused = (error: unknown): error is PauseError.PermissionDenied =>
  error instanceof PauseError.PermissionDenied && !isUnchecked(error);

/**
 * Nobody could say whether the answer is good: this build has not what the pause was asked through or may not continue the
 * execution (another one may), or the hook, the directory or the interpreter that would say it failed.
 */
export const isNotNow = (error: unknown): boolean =>
  error instanceof ExecutionError.IncompatibleResume ||
  ((error instanceof PauseError.PermissionDenied ||
    error instanceof PauseError.UninterpretableReply) &&
    isUnchecked(error));

/** Nobody can read this reply. */
export const isReplyRefused = (error: unknown): error is PauseError.UninterpretableReply =>
  error instanceof PauseError.UninterpretableReply && !isUnchecked(error);
