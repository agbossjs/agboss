/** How many settled notices an instance remembers: one it forgot costs one take of the tree's lease, never a second notice. */
const SETTLED_KEPT = 10_000;

/**
 * The notices this instance found settled, by the hold (tree and epoch) and the stage. Without them every tick of every instance would take
 * the lease of every held tree, a new token each time, only to read under it that the notice was told long ago.
 */
export class SettledNotices {
  readonly #keys = new Set<string>();

  constructor(private readonly kept = SETTLED_KEPT) {}

  has(key: string): boolean {
    return this.#keys.has(key);
  }

  add(key: string): void {
    this.#keys.add(key);
    if (this.#keys.size <= this.kept) return;
    for (const oldest of this.#keys) {
      this.#keys.delete(oldest);
      break;
    }
  }
}
