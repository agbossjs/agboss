import type { ShadowJudgeVerdict } from "./shadow-judges.js";

/**
 * What `agboss eval shadow-replay` (#1477) says of one kept execution replayed through a candidate build: how it
 * diverged from what production did, structure only — names, statuses, route signatures, codes and numbers, never an
 * argument, an answer or a text the execution carried.
 */

/** How a replayed execution compares with the kept one. */
export enum ShadowDivergenceKind {
  /** The same terminal status, finish and route, every boundary call served from the frozen cassette. */
  Matched = "matched",
  /** It ended within the frozen boundaries, but its route or its finish changed. */
  RouteChanged = "route-changed",
  /** It called a boundary the kept execution never called with those arguments (or reached the network): halted there. */
  DivergedBoundary = "diverged-boundary",
  /** It paused where the kept execution did not, or under a target no kept answer is there for. */
  NewPause = "new-pause",
  /** It finished without opening a pause the kept execution was answered at. */
  MissingPause = "missing-pause",
  /** It failed where the kept execution did not. */
  NewError = "new-error",
  /** It finished where the kept execution failed. */
  ResolvedError = "resolved-error",
}

/** What lies outside the process: the boundaries a replay freezes, and the network it blocks. */
export enum ShadowBoundary {
  Tool = "tool",
  Mcp = "mcp",
  Rag = "rag",
  Action = "action",
  A2A = "a2a",
  Channel = "channel",
  /** A request or a socket that is not a `@ModelProvider`'s (`eval.network-blocked`). */
  Network = "network",
}

/** Where a replay left its frozen world: the boundary and the component's name (or how the network was reached), no argument. */
export interface ShadowBoundaryMiss {
  readonly boundary: ShadowBoundary;
  readonly name: string;
}

/** How an execution ended or rested. */
export enum ShadowEnd {
  Finished = "finished",
  Failed = "failed",
  Paused = "paused",
  Stopped = "stopped",
  Cancelled = "cancelled",
}

/** One side of a comparison: how it ended, where, by which route, at what cost. */
export interface ShadowSide {
  readonly end: ShadowEnd;
  /** The finish's name; absent unless it finished. */
  readonly finish?: string;
  /** The digest of its path (`routeSignatureOf`); absent for a failed replay whose candidate keeps no history. */
  readonly routeSignature?: string;
  /** The code of its failure (`AGBossError.code`), never its message; absent unless it failed. */
  readonly errorCode?: string;
  readonly usd: number;
  readonly tokens: number;
  /** Its wall time, in milliseconds; absent for a kept execution that never ended. */
  readonly latencyMs?: number;
}

/** One kept execution replayed. */
export interface ShadowReplay {
  readonly executionId: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly start: string;
  readonly kind: ShadowDivergenceKind;
  readonly kept: ShadowSide;
  readonly candidate: ShadowSide;
  /** The boundary the replay left its world at (`DivergedBoundary`). */
  readonly boundary?: ShadowBoundaryMiss;
  /** The pause target of a `NewPause` or a `MissingPause`. */
  readonly pauseTarget?: string;
  /** How many boundary calls the cassette served. */
  readonly served: number;
  /** The suites' judges of its start on both sides (`--judges`, #726); absent when none was asked for, or its start has none. */
  readonly judges?: readonly ShadowJudgeVerdict[];
  /** What those judges' model calls cost, charged to the cap beside the candidate's spend. */
  readonly judgeSpend?: { readonly usd: number; readonly tokens: number };
}

/** Kept executions that were not replayed, by why. */
export interface ShadowSkipped {
  /** Their payloads were compacted (`compactPayloadsBefore`), or their checkpoint was unreadable: nothing to replay. */
  readonly compacted: number;
  /** Still running: no outcome to compare with. */
  readonly running: number;
  /** Their start is not a start of the candidate build. */
  readonly unknownStart: number;
  /** An operator stopped or cancelled them: an outcome no replay can reproduce. */
  readonly interrupted: number;
}
