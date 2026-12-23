import fc from "fast-check";

/** Any value that holds no secret: what stands around one. */
const junk = fc.jsonValue({ maxDepth: 1 });
/** A key that is neither a sensitive field's name nor one an object treats apart. */
const key = fc.stringMatching(/^[a-z]{1,6}$/u).map((name) => `x_${name}`);

const escapedOf = (letter: string): string =>
  `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** The ways a value stands in a text: JSON, JSON of JSON, after a prefix, cut, its key escaped. */
const asText = fc.constantFrom<(value: unknown) => string>(
  (value) => JSON.stringify(value),
  (value) => JSON.stringify(JSON.stringify(value)),
  (value) => `Result: ${JSON.stringify(value)}`,
  (value) => `Result: ${JSON.stringify(JSON.stringify(value))}`,
  (value) => JSON.stringify(value).slice(0, -1),
  (value) =>
    JSON.stringify(value).replace(/"(\p{L})/gu, (_, letter: string) => `"${escapedOf(letter)}`),
  (value) =>
    `Result: ${JSON.stringify(value).replace(/"(\p{L})/gu, (_, letter: string) => `"${escapedOf(letter)}`)}`,
);

/**
 * A value that holds the field `name` with `secret` at a random depth (#1763): below objects, map fields, lists and
 * texts that hold JSON in some way, beside random fields, also beside the declared fields `declared` of a DTO it then looks like.
 */
export function placedSecretOf(
  name: string,
  secret: string,
  declared: Readonly<Record<string, unknown>>,
): fc.Arbitrary<Record<string, unknown>> {
  const { placed } = fc.letrec<{ placed: Record<string, unknown> }>((tie) => ({
    placed: fc.oneof(
      { maxDepth: 5, withCrossShrink: true },
      fc
        .record({ extra: fc.dictionary(key, junk, { maxKeys: 2 }), inList: fc.boolean() })
        .map(({ extra, inList }) => ({ ...extra, [name]: inList ? [secret] : secret })),
      fc
        .tuple(key, tie("placed"), fc.dictionary(key, junk, { maxKeys: 2 }))
        .map(([at, inner, extra]) => ({ ...extra, [at]: inner })),
      fc
        .tuple(key, tie("placed"), fc.array(junk, { maxLength: 2 }))
        .map(([at, inner, before]) => ({ [at]: [...before, inner] })),
      fc.tuple(key, tie("placed"), asText).map(([at, inner, text]) => ({ [at]: text(inner) })),
      fc.tuple(key, tie("placed")).map(([at, inner]) => ({ ...declared, [at]: inner })),
    ),
  }));
  return placed;
}
