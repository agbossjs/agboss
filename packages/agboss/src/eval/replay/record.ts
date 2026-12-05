import { entryOf } from "./entry.js";
import { replayLastFileOf } from "./last.js";
import type { Asked, EvalReplay, ReplayAsk } from "./session.js";

/** What a live value becomes in the cache (#863): the call that runs it, and the write of its entry and of the pointer to its manifest. */

/** `live()`'s value; a live that threw is told (`told`) and thrown as it is. */
export async function liveOrTold<T>(live: () => Promise<T>, told: () => void): Promise<T> {
  try {
    return await live();
  } catch (error) {
    told();
    throw error;
  }
}

/** Writes the live value and the pointer to its manifest; `undefined` when both were written, else why not. */
export function recordFailure<T>(
  replay: EvalReplay,
  ask: ReplayAsk<T>,
  asked: Asked,
  value: T,
): "write-failed" | undefined {
  const { keyParts, file, manifest } = asked;
  const written = ask.recordOf === undefined ? value : ask.recordOf(value);
  const entry = entryOf(keyParts, manifest, written, replay.now());
  const last = replayLastFileOf(keyParts.kind, keyParts.suite, keyParts.judge ?? keyParts.node);
  try {
    replay.store.write(file, entry);
    replay.store.write(last, {
      schema: entry.schema,
      kind: entry.kind,
      manifest,
      recordedAt: entry.recordedAt,
    });
    return undefined;
  } catch {
    return "write-failed";
  }
}
