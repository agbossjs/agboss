/**
 * The keys of one masked object: two that a mask made the same are kept apart (`<email>`, `<email>#2`, `<email>#3`), so no entry
 * is dropped.
 */
export class FreeKeys {
  readonly #taken = new Set<string>();
  /** The next suffix to try of each key met twice: an object of many such keys is read in one pass. */
  readonly #next = new Map<string, number>();

  /** `key`, or its first suffixed form no other key has. */
  free(key: string): string {
    let own = key;
    let suffix = this.#next.get(key) ?? 2;
    for (; this.#taken.has(own); suffix += 1) own = `${key}#${String(suffix)}`;
    this.#next.set(key, suffix);
    this.#taken.add(own);
    return own;
  }
}
