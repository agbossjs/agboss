import { Ttl } from "../units/index.js";
import type { SecretBinding, SecretSourceProvider } from "./secret-runtime.js";

/** What the manager keeps of the secrets of one fetch (#1619). */

export interface Cell {
  readonly binding: SecretBinding;
  value: string;
}

export interface Group {
  readonly bindings: SecretBinding[];
  readonly cells: Cell[];
  interval: number;
  ttl: number | undefined;
  backoff: number;
  isRejected: boolean;
  isFailing: boolean;
  flight: Promise<void> | undefined;
  timer: AbortController | undefined;
}

/** The fetches of `bindings`: one group per `(provider, secretId, version)`, renewed as often as its keenest binding asks. */
export function groupsOf(bindings: readonly SecretBinding[]): Group[] {
  const groups = new Map<string, Group>();
  const ids = new Map<SecretSourceProvider, number>();
  for (const binding of bindings) {
    if (!ids.has(binding.provider)) ids.set(binding.provider, ids.size);
    const id = `${String(ids.get(binding.provider))}\0${binding.secretId}\0${binding.version ?? ""}`;
    const group = groups.get(id) ?? newGroup();
    group.bindings.push(binding);
    group.cells.push({ binding, value: "" });
    groups.set(id, group);
  }
  for (const group of groups.values()) group.interval = intervalOf(group.bindings);
  return [...groups.values()];
}

const newGroup = (): Group => ({
  bindings: [],
  cells: [],
  interval: Number.POSITIVE_INFINITY,
  ttl: undefined,
  backoff: 0,
  isRejected: false,
  isFailing: false,
  flight: undefined,
  timer: undefined,
});

function intervalOf(bindings: readonly SecretBinding[]): number {
  const asked = bindings.map((one) => one.refreshInterval).filter((one) => one !== undefined);
  return Math.min(...asked.map((one) => (one === Ttl.Forever ? Number.POSITIVE_INFINITY : one)));
}
