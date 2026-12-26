import type { AppDeps } from "./app-deps.js";

/** How many ids are remembered: more than the trees one instance recovers at a time. */
const MOST = 10_000;

/** The ids a process saw last, bounded: the oldest is forgotten first. */
export class RecentIds {
  readonly #ids = new Set<string>();

  constructor(private readonly most: number = MOST) {}

  has(id: string): boolean {
    return this.#ids.has(id);
  }

  add(id: string): void {
    this.#ids.delete(id);
    this.#ids.add(id);
    if (this.#ids.size <= this.most) return;
    for (const oldest of this.#ids) {
      this.#ids.delete(oldest);
      break;
    }
  }
}

const readTrees = new WeakMap<AppDeps, RecentIds>();

/**
 * The trees whose checkpoint this process read under their lease, and lived (#1878). A look that reads a checkpoint before it takes the
 * lease does so only for them: of any other tree the first read is under the lease, where a process that dies of it leaves its note.
 */
export function treesReadBy(deps: AppDeps): RecentIds {
  const known = readTrees.get(deps) ?? new RecentIds();
  readTrees.set(deps, known);
  return known;
}
