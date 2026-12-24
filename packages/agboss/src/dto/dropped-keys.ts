/** Where a value sits in what was given: the keys and indexes down to it. */
type KeyPath = readonly (string | number)[];

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The paths of `raw` the validated `parsed` does not have: keys a schema dropped, at any depth. */
export function droppedKeysOf(raw: unknown, parsed: unknown, at: KeyPath = []): readonly KeyPath[] {
  const dropped: KeyPath[] = [];
  if (Array.isArray(raw) && Array.isArray(parsed))
    raw.forEach((item, index) =>
      dropped.push(...droppedKeysOf(item, parsed[index], [...at, index])),
    );
  else if (isPlainObject(raw) && isPlainObject(parsed))
    for (const [key, item] of Object.entries(raw))
      if (Object.hasOwn(parsed, key))
        dropped.push(...droppedKeysOf(item, parsed[key], [...at, key]));
      else dropped.push([...at, key]);
  return dropped;
}
