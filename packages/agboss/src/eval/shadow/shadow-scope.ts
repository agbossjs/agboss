import { AsyncLocalStorage } from "node:async_hooks";
import type { ShadowAnswers } from "./shadow-cassette.js";
import type { ShadowTranscripts } from "./shadow-files.js";
import type { ShadowTripwire } from "./shadow-tripwire.js";

/**
 * The replay — or the eval attempt (#884) — a piece of code runs for (#1477): its cassette and its tripwire, carried by the async context — so with
 * `--concurrency` above 1 a boundary call or a request is answered, or stopped, for the replay that made it and no
 * other. A frozen boundary called outside any replay is refused; the network is blocked inside every scope.
 */
export interface ShadowScope {
  readonly cassette: ShadowAnswers;
  readonly tripwire: ShadowTripwire;
  /** The kept transcriptions of the replay's files (#1683); none for the build's scope. */
  readonly transcripts?: ShadowTranscripts;
}

/** The name a replay's instance is built and rebuilt under (`builtForEvalOf`, `attemptChangeOf`). */
// Stryker disable next-line StringLiteral: it keys only the eval PII test key of an application with no piiSecret
export const SHADOW_SUITE = "shadow-replay";

const scopes = new AsyncLocalStorage<ShadowScope>();

/** Runs `work`, and everything it starts, for one replay (or for the build, with a cassette of no call). */
export const inShadowScope = <T>(scope: ShadowScope, work: () => Promise<T>): Promise<T> =>
  scopes.run(scope, work);

/** The replay the running code belongs to; `undefined` outside every one. */
export const currentShadowScope = (): ShadowScope | undefined => scopes.getStore();
