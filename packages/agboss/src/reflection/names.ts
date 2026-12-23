/**
 * The names a rollup is keyed by (#1664, Q5): a node, a workflow, a profile, an error code. They are the framework's own
 * identifiers, yet an entry named like a member of `Object` (`__proto__`, `constructor`) must never reach a store's JSON, so
 * the recorder refuses such a name where it builds the delta and the store never sees one.
 */

/** The longest name a delta carries. */
export const MAX_NAME_LENGTH = 256;

/** Whether a UTF-16 unit of `name` is a control character. */
const hasControl = (name: string): boolean =>
  Array.from({ length: name.length }, (_, at) => name.charCodeAt(at)).some(
    (code) => code < 0x20 || code === 0x7f,
  );

/** `name` when it may key a rollup, `undefined` when the recorder refuses it. */
export function nameOf(name: string): string | undefined {
  if (name === "" || name.length > MAX_NAME_LENGTH || hasControl(name)) return undefined;
  if (name === "prototype" || name in Object.prototype) return undefined;
  return name;
}
