const remembered = new Map<string, boolean>();

/** A helper that keeps a module-level cache: the component that calls it keeps state. */
export function remember(id: string): void {
  remembered.set(id, true);
}
