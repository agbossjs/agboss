import { durationLabel } from "../units/duration-label.js";
import {
  fallbackOf,
  modelProviderOf,
  type KeptModelProviderOptions,
} from "./model-provider.decorator.js";
import { ModelKind } from "./model-kind.js";
import { longestWaitOf } from "./retry-policy.js";
import type { ModelProviderDirectory } from "./resolve.js";
import type { ModelUse } from "./uses.js";

/**
 * What one model call can take at most (#1462, decisions 30 and 42), read from the declarations
 * alone: the output tokens (`maxTokens` plus a reasoning `budget`, per attempt) and the wall-clock
 * time (the provider's `timeout` — for a streamed answer its `maxStreamDuration` too — over every
 * attempt of its `retryPolicy` with the longest wait between two, then the same for each provider of
 * its `fallback` chain). The time a call waits in the provider's rate-limit queue, after a 429 or
 * for a breaker is not in it: it has no declared bound, and the report says so.
 */

/** A decisions model answers in a few tokens: its output ceiling when the use sets none. */
export const DECISIONS_MAX_OUTPUT_TOKENS = 16;

export interface CallBound {
  /** The longest a call takes, in milliseconds. */
  readonly time: number;
  /** The most output tokens a call can bill, completion and reasoning together, over every attempt. */
  readonly tokens: number;
  /** How the numbers are made: `3 attempts × 60 s`. */
  readonly label: string;
}

interface Hop {
  readonly time: number;
  readonly attempts: number;
  readonly perAttempt: number;
}

/** One provider's attempts: the longest one (a stream by its total ceiling) and the waits between them. */
function hopOf(options: KeptModelProviderOptions): Hop {
  const attempts = options.retryPolicy?.maxAttempts ?? 1;
  const perAttempt = Math.max(options.timeout, options.maxStreamDuration ?? 0);
  const time =
    attempts * perAttempt + (attempts - 1) * longestWaitOf(options.retryPolicy ?? undefined);
  return { time, attempts, perAttempt };
}

/** The providers a call may reach: the one that serves it, then each fallback; a loop in the chain is the rules' to refuse. */
function chainOf(first: KeptModelProviderOptions): readonly KeptModelProviderOptions[] {
  const chain: KeptModelProviderOptions[] = [];
  const seen = new Set<string>();
  for (
    let options: KeptModelProviderOptions | undefined = first;
    options !== undefined && !seen.has(options.name);
    options = next(options)
  ) {
    seen.add(options.name);
    chain.push(options);
  }
  return chain;
}

function next(options: KeptModelProviderOptions): KeptModelProviderOptions | undefined {
  const fallback = fallbackOf(options);
  return fallback === undefined ? undefined : modelProviderOf(fallback.provider);
}

/**
 * The most output tokens of one attempt: a decisions call its small fixed output; a chat call `maxTokens`
 * plus a reasoning `budget` (an effort alone adds nothing: `maxTokens` holds completion and thinking
 * together). `undefined` for a chat use with no `maxTokens`.
 */
function tokensPerAttempt(use: ModelUse, provider: KeptModelProviderOptions): number | undefined {
  if (use.purpose === ModelKind.Decisions) return DECISIONS_MAX_OUTPUT_TOKENS;
  // an embedding generates no output token (#1519): its bound is its time alone
  if (use.purpose === ModelKind.Embeddings) return 0;
  const maxTokens = use.settings?.maxTokens;
  if (maxTokens === undefined) return undefined;
  // Stryker disable next-line OptionalChaining: equivalent: `maxTokens` was read from the settings above, so they are there
  const reasoning = use.settings?.reasoning ?? provider.reasoning;
  return maxTokens + (reasoning.kind === "on" ? (reasoning.budget?.tokens ?? 0) : 0);
}

/**
 * The bound of one call of a model use; `undefined` when the use has no provider it resolves to or a
 * chat use has no `maxTokens` (assembly refuses both before this is read).
 */
export function callBoundOf(
  use: ModelUse,
  directory: ModelProviderDirectory,
): CallBound | undefined {
  const resolution = directory.resolve(use);
  if (resolution.kind === "problem") return undefined;
  const provider = resolution.provider.options;
  const perAttemptTokens = tokensPerAttempt(use, provider);
  if (perAttemptTokens === undefined) return undefined;
  const hops = chainOf(provider).map(hopOf);
  const attempts = hops.reduce((total, hop) => total + hop.attempts, 0);
  const label = hops
    .map(
      (hop, index) =>
        `${index === 0 ? "" : "fallback "}${String(hop.attempts)} × ${durationLabel(hop.perAttempt)}`,
    )
    .join(", ");
  return {
    time: hops.reduce((total, hop) => total + hop.time, 0),
    tokens: attempts * perAttemptTokens,
    label,
  };
}
