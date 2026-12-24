import { FileError } from "../../core/error-families/remote-errors.js";
import { FileRefusal, FileUnavailableReason } from "../../files/file-errors.js";

/** What a developer does about a tool's answer withheld for one of its files (#1763): fixed texts, never a file's name or content. */

const INLINE_TOO_LARGE =
  "its inline files are over the cap (64 KB a file, 256 KB together) and no file store is listed: list a FileRepository in the providers of @Application, or let the tool give smaller files";
const DIGEST_MISMATCH =
  "a file's sha256 or sizeBytes is not that of its bytes: let the tool give the digest and the size of the bytes it returns";

/** The advice for what failed, when there is one. */
export function adviceOf(cause: unknown): string | undefined {
  if (cause instanceof FileError.Refused && cause.refusal === FileRefusal.InlineTooLarge)
    return INLINE_TOO_LARGE;
  if (
    cause instanceof FileError.Unavailable &&
    cause.reason === FileUnavailableReason.DigestMismatch
  )
    return DIGEST_MISMATCH;
  return undefined;
}
