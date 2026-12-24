/**
 * Pretty-printed canonical JSON (RFC 8785 key order: UTF-16 code units, 2-space indent, `undefined` object properties
 * omitted) written directly without round-tripping through `JSON.parse`, so integer-like keys such as `"10"` and `"2"`
 * keep strict code-unit order (`"10"` before `"2"` before `"a"`).
 */

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function formatValue(value: unknown, depth: number): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const pad = "  ".repeat(depth);
  const next = "  ".repeat(depth + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => (item === undefined ? "null" : formatValue(item, depth + 1)));
    return `[\n${items.map((item) => `${next}${item}`).join(",\n")}\n${pad}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => Reflect.get(value, key) !== undefined)
    .sort(byCodeUnits);
  if (keys.length === 0) return "{}";
  const entries = keys.map(
    (key) => `${next}${JSON.stringify(key)}: ${formatValue(Reflect.get(value, key), depth + 1)}`,
  );
  return `{\n${entries.join(",\n")}\n${pad}}`;
}

export const canonicalPrettyJson = (value: unknown): string => `${formatValue(value, 0)}\n`;
