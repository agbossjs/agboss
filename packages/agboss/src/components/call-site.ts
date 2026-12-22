import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

/** The framework's own source (src/ or dist/): frames inside it are skipped. */
const FRAMEWORK = fileURLToPath(new URL("../", import.meta.url));

/**
 * The absolute files of the stack's frames, innermost first, read through the V8 CallSite API
 * (structured frames, no parsing of stack text).
 */
function stackFiles(): readonly string[] {
  // V8's hook is a plain function property meant to be swapped and restored, not a bound method
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = Error.prepareStackTrace;
  Error.prepareStackTrace = (_error, frames) => frames;
  try {
    const frames = new Error().stack as unknown as readonly NodeJS.CallSite[];
    return frames.flatMap((frame) => {
      const name = frame.getFileName();
      if (name === null) return [];
      const file = name.startsWith("file:") ? fileURLToPath(name) : name;
      return isAbsolute(file) ? [file] : [];
    });
  } finally {
    Error.prepareStackTrace = original;
  }
}

/**
 * The file a decorator factory was called in, the framework's own included (#1620): the first stack frame
 * that is neither this module nor the decorators'. `undefined` when the stack names no file.
 */
export function declaringFile(): string | undefined {
  return stackFiles().find(
    (file) => !/[\\/]components[\\/](call-site|decorators)\.[jt]s$/u.test(file),
  );
}

/**
 * The file that called a decorator factory — the first stack frame outside the framework. How `@Agent`
 * finds its prompt file next to it, like Angular's `templateUrl` (Angular's compiler knows the file; a
 * decorator does not).
 */
export function callerFile(): string | undefined {
  return stackFiles().find((file) => !file.startsWith(FRAMEWORK));
}
