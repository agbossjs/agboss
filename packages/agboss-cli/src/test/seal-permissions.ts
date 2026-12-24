import { basename } from "node:path";
import { nameRefusal, refusalIn, type SealedError, type Surface } from "./sealed-error.js";

/**
 * Tells what Node's permission model refuses in the proofs' process (#1625): a file written outside the temporary folder,
 * a native addon. The code gets Node's own error, as it would anywhere; the attempt is recorded, so code that swallows it
 * does not leave a run that "held", or a violation that blames the workflow for what the seal did.
 */

type Method = (this: unknown, ...args: unknown[]) => unknown;

/** `run`, whose refusal is given to `tell` however it comes: thrown, rejected, or handed to a callback. */
function watched(run: Method, tell: (error: unknown) => void): Method {
  return new Proxy(run, {
    apply(target, self, args: unknown[]): unknown {
      const done = args.at(-1);
      const given =
        typeof done === "function"
          ? args.with(-1, function told(this: unknown, ...answer: unknown[]): unknown {
              tell(answer[0]);
              return (done as Method).apply(this, answer);
            })
          : args;
      try {
        const result: unknown = Reflect.apply(target, self, given);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          tell(error);
          throw error;
        });
      } catch (error) {
        tell(error);
        throw error;
      }
    },
  });
}

/** The functions of `node:fs`: not its classes, nor what takes a listener it knows again later (`unwatchFile`). */
const isCall = (name: string, value: unknown): value is Method =>
  typeof value === "function" && /^[a-z]/u.test(name) && !/watch/iu.test(name);

/** Records every refusal of `fs`, `fs.promises` and `process.dlopen`; what is allowed is as it was. */
export function tellPermissions(
  fs: Surface,
  process: { dlopen?: unknown },
  tell: (refusal: SealedError) => void,
): void {
  const tellRefusal = (error: unknown): void => {
    const refusal = refusalIn(error);
    if (refusal !== undefined) tell(refusal);
  };
  for (const surface of [fs, fs.promises as Surface])
    for (const [name, value] of Object.entries(surface))
      if (isCall(name, value)) surface[name] = watched(value, tellRefusal);
  const dlopen = process.dlopen as Method;
  process.dlopen = function named(this: unknown, ...args: unknown[]): unknown {
    try {
      return dlopen.apply(this, args);
    } catch (error) {
      if (error instanceof Error && refusalIn(error) !== undefined)
        nameRefusal(error, `load the native addon ${basename(String(args[1]))}`);
      tellRefusal(error);
      throw error;
    }
  };
}
