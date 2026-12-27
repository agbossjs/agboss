import { ApplicationRefusal, revived } from "./remote-answer.js";
import { CliError } from "../cli/errors.js";
import type { RemoteCall, RemoteClient } from "./remote-client.js";

/** What the commands read of a streamed answer (#1626): its lines while they come, and one error when they stop before the end. */

/** One line of an NDJSON answer: an object that says its kind. */
export type KindLine = Readonly<Record<string, unknown>> & { readonly kind: string };

/** The lines of `call`; a break of the stream is `broken()`, a refusal of the control plane passes as it is. */
export async function* unbrokenLines(
  client: RemoteClient,
  call: RemoteCall,
  broken: () => Error,
  stop?: AbortSignal,
): AsyncGenerator<string> {
  try {
    yield* client.lines(call, stop);
  } catch (error) {
    if (error instanceof CliError || error instanceof ApplicationRefusal) throw error;
    throw broken();
  }
}

/** A line as the object it is, its instants as dates; `undefined` for one that says no kind. */
export function kindLineOf(text: string): KindLine | undefined {
  // prettier-ignore
  try {
    const value = JSON.parse(text, revived) as { kind?: unknown } | null;
    // Stryker disable next-line OptionalChaining: null.kind throws inside try/catch, which returns undefined either way
    return typeof value?.kind === "string" ? (value as KindLine) : undefined;
  }
  // Stryker disable next-line BlockStatement: equivalent: an empty catch leaves the function with `undefined`, as its return does
  catch {
    return undefined;
  }
}
