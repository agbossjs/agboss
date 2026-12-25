const ENGLISH = new Intl.Collator("en");

/**
 * The one order of names (#1757): English collation, whatever the locale of the process. Hashes and the names a checkpoint stores
 * rest on it, so it never changes. Different names English calls equal are ordered by code units: the order is total.
 */
export const byName = (left: string, right: string): number =>
  ENGLISH.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0);

/** The parts of a slot's name, in one order: `list:oneOf(ZDto,AaDto)` and `list:oneOf(AaDto,ZDto)` have the same. */
const partsOf = (slot: string): string => slot.split(/[(,)]/).sort().join();

/**
 * Whether one of the `held` slots is `slot` with its classes in another order: a list of several classes that a release before one
 * order (0.1.3) stored under another locale. The value is there under a name nobody reads, so it is never taken for absent.
 */
export const isHeldOtherwiseSorted = (held: Iterable<string>, slot: string): boolean =>
  [...held].some((name) => name !== slot && partsOf(name) === partsOf(slot));
