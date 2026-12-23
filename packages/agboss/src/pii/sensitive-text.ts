/** The names of the `sensitive` fields, each with what a value of it is shown as. */
export type SensitiveNames = ReadonlyMap<string, (value: string) => string>;

const literal = (name: string): string => name.replace(/[$.*+?^{}()|[\]\\]/g, String.raw`\$&`);

/**
 * `"name": 12.5` and `"name": "text"` of the given names, as JSON writes them — at the top of a text, or escaped in a text inside
 * another (as many as 31 slashes: five texts deep).
 */
const fieldsIn = (names: Iterable<string>): RegExp =>
  new RegExp(
    String.raw`(\\{0,31})"(${[...names].map(literal).join("|")})\1"(\s*:\s*)` +
      String.raw`(?:(-?\d[\d.eE+-]*)|"((?:[^"\\]|\\.)*)"?|\\{1,31}"([^"\\]*))`,
    "g",
  );

/**
 * What hides, in a text that is not JSON as a whole — a tool's answer cut at its `maxResultSize`, a history's line
 * (`start desk: {…}`) — the `sensitive` fields written in it as JSON. Nothing there tells the object a field is of, so its name is
 * enough.
 */
export function textHiderOf(names: SensitiveNames): (text: string) => string {
  if (names.size === 0) return (text) => text;
  const fields = fieldsIn(names.keys());
  return (text) =>
    text.replace(
      fields,
      (
        whole: string,
        slashes: string,
        name: string,
        colon: string,
        number: string | undefined,
        plain: string | undefined,
        escaped: string | undefined,
      ) => {
        const shown = names.get(name)?.(number ?? plain ?? escaped ?? "");
        if (shown === undefined) return whole;
        const quote = `${slashes}"`;
        // the closing quote of an escaped text was left where it is
        const end = escaped === undefined ? quote : "";
        return `${quote}${name}${quote}${colon}${quote}${shown}${end}`;
      },
    );
}
