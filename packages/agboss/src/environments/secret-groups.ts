import { Ttl, type Milliseconds } from "../units/index.js";
import type { SecretBinding, SecretSourceProvider } from "./secret-runtime.js";

/** What the manager keeps of the secrets of one fetch (#1619). */

export interface Cell {
  readonly binding: SecretBinding;
  value: string;
  /** The value the server refused, until the store gives another. */
  refused: string | undefined;
  /** The value a refusal may have been about: asked for again, and served meanwhile. */
  doubted: string | undefined;
}

export interface Group {
  readonly bindings: SecretBinding[];
  readonly cells: Cell[];
  interval: number;
  /** How long one fetch may take, the least any binding allows; none: the store bounds itself. */
  timeout: Milliseconds | undefined;
  /** Asked once, `Ttl.Forever`: no lease's ttl asks again. */
  isPinned: boolean;
  ttl: number | undefined;
  backoff: number;
  isFailing: boolean;
  /** A refusal came while a fetch was in flight: another follows it. */
  isAgain: boolean;
  /** When the last refusal fetched, on the clock's monotonic time; the next waits `invalidateGap`. */
  lastInvalidatedAt: number | undefined;
  invalidateGap: number;
  flight: Promise<void> | undefined;
  timer: AbortController | undefined;
}

/** The fetches of `bindings`: one group per `(provider, secretId, version)`, renewed as often as its keenest binding asks. */
export function groupsOf(bindings: readonly SecretBinding[]): Group[] {
  const groups = new Map<string, Group>();
  const ids = new Map<SecretSourceProvider, number>();
  for (const binding of bindings) {
    if (!ids.has(binding.provider)) ids.set(binding.provider, ids.size);
    // a pinned binding is asked once, so it never shares a fetch with one that is renewed
    // Stryker disable next-line EqualityOperator: equivalent: pinned is only a boolean partition key in id, so negating it creates the exact same groups
    const pinned = binding.refreshInterval === Ttl.Forever;
    const id = [
      ids.get(binding.provider),
      binding.secretId,
      binding.version ?? "",
      binding.versionId ?? "",
      pinned,
    ].join("\0");
    const group = groups.get(id) ?? newGroup();
    group.bindings.push(binding);
    group.cells.push({ binding, value: "", refused: undefined, doubted: undefined });
    groups.set(id, group);
  }
  for (const group of groups.values()) {
    group.interval = intervalOf(group.bindings);
    group.timeout = timeoutOf(group.bindings);
    // Stryker disable next-line MethodExpression: every binding in a group shares the same pinned boolean from line 42
    group.isPinned = group.bindings.every((one) => one.refreshInterval === Ttl.Forever);
  }
  return [...groups.values()];
}

const newGroup = (): Group => ({
  bindings: [],
  cells: [],
  interval: Number.POSITIVE_INFINITY,
  timeout: undefined,
  // Stryker disable next-line BooleanLiteral: groupsOf overwrites isPinned before returning every group
  isPinned: false,
  ttl: undefined,
  backoff: 0,
  isFailing: false,
  isAgain: false,
  lastInvalidatedAt: undefined,
  invalidateGap: 1000,
  flight: undefined,
  timer: undefined,
});

function intervalOf(bindings: readonly SecretBinding[]): number {
  const asked = bindings.map((one) => one.refreshInterval).filter((one) => one !== undefined);
  return Math.min(...asked.map((one) => (one === Ttl.Forever ? Number.POSITIVE_INFINITY : one)));
}

function timeoutOf(bindings: readonly SecretBinding[]): Milliseconds | undefined {
  const asked = bindings.map((one) => one.timeout).filter((one) => one !== undefined);
  return asked.length === 0 ? undefined : (Math.min(...asked) as Milliseconds);
}
