import { ValidationError } from "../core/error-families/effect-errors.js";
import { PauseError } from "../core/error-families/pause-errors.js";

/**
 * Whether the core refused an answer, or only could not check it. A `PermissionDenied` or an `UninterpretableReply` with a cause
 * is a hook, a directory or an interpreter that failed: it says nothing about the person or the text, so the same answer is
 * taken again later and never told as refused. A value that does not fit is a verdict: its cause is the validation's own.
 */
const isUnchecked = ({ cause }: Error): boolean =>
  cause !== undefined && !(cause instanceof ValidationError.DtoInvalid);

/** This person may not answer the pause. */
export const isPersonRefused = (error: unknown): error is PauseError.PermissionDenied =>
  error instanceof PauseError.PermissionDenied && !isUnchecked(error);

/** Nobody can read this reply. */
export const isReplyRefused = (error: unknown): error is PauseError.UninterpretableReply =>
  error instanceof PauseError.UninterpretableReply && !isUnchecked(error);
