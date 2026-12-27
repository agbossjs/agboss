/**
 * A deterministic YAML writer for the manifests of `agboss deploy generate` (#1617): maps keep the order they are built
 * in, every string that could read as another type is double-quoted, no timestamp, no anchor.
 */
export type YamlValue =
  | string
  | number
  | boolean
  | null
  | readonly YamlValue[]
  | { readonly [key: string]: YamlValue | undefined };

const PLAIN = /^[A-Za-z_/][A-Za-z0-9_./-]*$/;
const RESERVED = /^(true|false|null|yes|no|on|off|y|n)$/i;

const isMap = (value: YamlValue): value is Readonly<Record<string, YamlValue | undefined>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const scalarOf = (value: string | number | boolean | null): string => {
  if (typeof value !== "string") return String(value);
  return PLAIN.test(value) && !RESERVED.test(value) ? value : JSON.stringify(value);
};

const isLeaf = (value: YamlValue): boolean =>
  !isMap(value) && !Array.isArray(value)
    ? true
    : isMap(value)
      ? Object.values(value).every((one) => one === undefined)
      : value.length === 0;

const leafOf = (value: YamlValue): string =>
  isMap(value) ? "{}" : Array.isArray(value) ? "[]" : scalarOf(value as string);

function linesOf(value: YamlValue, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (Array.isArray(value))
    return (value as readonly YamlValue[]).flatMap((item) => {
      if (isLeaf(item)) return [`${pad}- ${leafOf(item)}`];
      // Stryker disable next-line StringLiteral: isLeaf(item) already handled empty maps and lists
      const [first = "", ...rest] = linesOf(item, indent + 2);
      return [`${pad}- ${first.slice(indent + 2)}`, ...rest];
    });
  if (!isMap(value)) return [`${pad}${scalarOf(value as string)}`];
  return Object.entries(value).flatMap(([key, one]) => {
    if (one === undefined) return [];
    if (isLeaf(one)) return [`${pad}${scalarOf(key)}: ${leafOf(one)}`];
    return [`${pad}${scalarOf(key)}:`, ...linesOf(one, indent + 2)];
  });
}

/** `value` as YAML text (one document, a trailing newline). */
export const yamlOf = (value: YamlValue): string => `${linesOf(value, 0).join("\n")}\n`;

/** `value` as JSON text with two-space indentation (one document, a trailing newline). */
export const jsonOf = (value: YamlValue): string => `${JSON.stringify(value, null, 2)}\n`;
