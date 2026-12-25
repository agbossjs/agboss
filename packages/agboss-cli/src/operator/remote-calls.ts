import type { OperatorSurface } from "./operator-surface.js";
import type { RemoteCall, RemoteClient } from "./remote-client.js";

/** What the calls of a remote surface share (#1626): a path segment, and how a read says that nothing is kept. */

/** `GET /executions/:id` for an id that holds nothing is `404 records.not-found`: the local surface says `undefined`. */
const isAbsent = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  JSON.stringify(Reflect.get(error, "advice") ?? {}).includes("records.not-found");

/** A read of one thing, `undefined` when nothing of it is kept. */
export async function foundOr404<T>(
  client: RemoteClient,
  call: RemoteCall,
): Promise<T | undefined> {
  try {
    return await client.call<T>(call);
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
}

/** A path segment. */
export const encoded = encodeURIComponent;
/** The calls of the surface of these names. */
export type Calls<TName extends keyof OperatorSurface> = Pick<OperatorSurface, TName>;
