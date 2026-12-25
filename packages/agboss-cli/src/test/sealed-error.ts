import { errorChainOf } from "@agboss/core/internal";

/** What a proof with no test is refused with (#1625): by `seal.ts`, and by Node's permission model (`proof-process.ts`). */

/** The refusal the project's code gets. */
export class SealedError extends Error {
  override name = "SealedError";
  readonly code = "proof.sealed";
  constructor(readonly attempt: string) {
    super(`${attempt}: refused, a proof with no test reaches nothing outside its own process`);
  }
}

/** A built-in module's exports, or a prototype, as what is changed. */
export type Surface = Record<string, unknown>;

/** Tells an attempt and gives its refusal. */
export type Refuse = (attempt: string) => SealedError;

/** What was tried when Node's permission model refused it: its own message offers flags `agboss` does not have. */
function attemptOf(error: Error & { readonly code?: unknown }): string | undefined {
  if (error.code === "ERR_DLOPEN_DISABLED") return "load a native addon";
  if (error.code !== "ERR_ACCESS_DENIED") return undefined;
  const { permission, resource } = error as { readonly permission?: string; resource?: string };
  if (permission === "FileSystemWrite" && resource !== undefined && resource !== "")
    return `write ${resource}`;
  return `use what needs a permission (${permission === undefined || permission === "" ? error.message : permission})`;
}

const named = new WeakMap<Error, SealedError>();

/** Says what an error of Node's was, better than its text does. */
export function nameRefusal(error: Error, attempt: string): void {
  named.set(error, new SealedError(attempt));
}

/** The refusal `thrown` is, or was caused by; `undefined` for an error of the project's own. */
export function refusalIn(thrown: unknown): SealedError | undefined {
  for (const at of errorChainOf(thrown, { limit: Number.POSITIVE_INFINITY })) {
    const known = at instanceof SealedError ? at : named.get(at);
    if (known !== undefined) return known;
    const attempt = attemptOf(at);
    if (attempt !== undefined) return new SealedError(attempt);
  }
  return undefined;
}
