import { dirname, resolve } from "node:path";
import ts from "typescript";

/**
 * The config of a project a trust decision stands on (#1467): read whole, or refused — a file that is missing, cannot be read or cannot
 * be parsed would make the digest cover something else than what the compiler reads.
 */

/** Why the `tsconfig` of a project cannot be taken as it is. */
export type SourceConfigFailure = "missing" | "unreadable" | "invalid";

/** A `tsconfig` a trust digest stands on that is missing, cannot be read or cannot be parsed: the digest would cover something else. */
export class SourceConfigError extends Error {
  override name = "SourceConfigError";
  constructor(
    readonly failure: SourceConfigFailure,
    /** The config's path from the root, POSIX. */
    readonly file: string,
    detail: string,
  ) {
    super(detail);
  }
}

/** The diagnostics that are no failure of a config: it names no root file (an empty `files` list, no input found), and the files are given. */
const NO_ROOT_FILES: ReadonlySet<number> = new Set([18002, 18003]);

/** The config at `path` from `root` (POSIX), read and parsed whole: any of that failing is a `SourceConfigError`, never a guess. */
export function strictConfigOf(
  root: string,
  path: string,
): Pick<ts.ParsedCommandLine, "options" | "fileNames"> {
  const file = resolve(root, path);
  if (!ts.sys.fileExists(file))
    throw new SourceConfigError("missing", path, `${path} is not there`);
  const text = ts.sys.readFile(file);
  if (text === undefined) throw new SourceConfigError("unreadable", path, `${path} cannot be read`);
  const read = ts.parseConfigFileTextToJson(file, text);
  if (read.error !== undefined)
    throw new SourceConfigError(
      "invalid",
      path,
      ts.flattenDiagnosticMessageText(read.error.messageText, ts.sys.newLine),
    );
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(file), undefined, file);
  const failed = parsed.errors.find((one) => !NO_ROOT_FILES.has(one.code));
  if (failed !== undefined)
    throw new SourceConfigError(
      "invalid",
      path,
      ts.flattenDiagnosticMessageText(failed.messageText, ts.sys.newLine),
    );
  return { ...parsed, options: { ...parsed.options, noEmit: true } };
}
