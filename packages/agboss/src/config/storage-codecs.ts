import { PayloadCodec } from "../storage/payload-codec.js";
import { ProfileError, ProfileErrorReason } from "./profile-error.js";

/**
 * The codecs of a profile's `databaseStorages` entries (#1689): `compression` and `additionalDecoders` are code, so only a
 * `.config.ts` holds them. The zod schema sees the entries without them (`withoutCodecs`); this file checks what it cannot.
 */

/** The keys of one `@DatabaseStorage`'s overlay only TypeScript holds: a codec is code. */
const TYPESCRIPT_ONLY_STORAGE_KEYS = ["compression", "additionalDecoders"] as const;

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (message: string): ProfileError =>
  new ProfileError({ reason: ProfileErrorReason.Invalid, message });

/** `entry` without its codecs. */
const withoutCodecKeys = (entry: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(entry).filter(
      ([key]) => !(TYPESCRIPT_ONLY_STORAGE_KEYS as readonly string[]).includes(key),
    ),
  );

/**
 * The `databaseStorages` shelf without the codecs of its entries; an entry that held nothing else is left out whole (the
 * schema asks every entry for a TTL). A shelf that is no record stays for the schema to refuse.
 */
export const withoutCodecs = (shelf: unknown): unknown =>
  !isPlain(shelf)
    ? shelf
    : Object.fromEntries(
        Object.entries(shelf).flatMap(([name, entry]): [string, unknown][] => {
          if (!isPlain(entry)) return [[name, entry]];
          const rest = withoutCodecKeys(entry);
          const isOnlyCodecs = Object.keys(rest).length === 0 && Object.keys(entry).length > 0;
          return isOnlyCodecs ? [] : [[name, rest]];
        }),
      );

const isCodecShape = (value: unknown): boolean =>
  isPlain(value) &&
  typeof value.codecId === "string" &&
  typeof value.compress === "function" &&
  typeof value.decompress === "function";

/** Whether `PayloadCodec` takes the codecs (a codec id that may not be written is its `TypeError`); the message of the refusal, or `undefined`. */
function refusedByCodec(compression: unknown, decoders: readonly unknown[]): string | undefined {
  try {
    new PayloadCodec(compression as never, decoders as never);
  } catch (error) {
    return error instanceof Error ? error.message : "a compression codec is invalid";
  }
  return undefined;
}

/** Why one entry's codecs are refused, or `undefined`. */
function problemOf(entry: Readonly<Record<string, unknown>>): string | undefined {
  const { compression, additionalDecoders } = entry;
  const decoders = additionalDecoders === undefined ? [] : additionalDecoders;
  if (compression !== undefined && !isCodecShape(compression))
    return ".compression takes Compression.zstd(), .gzip(), .brotli(), .deflate(), .none() or a PayloadCompressor";
  if (!Array.isArray(decoders) || !decoders.every(isCodecShape))
    return ".additionalDecoders takes a list of PayloadCompressors";
  const refused = refusedByCodec(compression, decoders);
  return refused === undefined ? undefined : `: ${refused}`;
}

/** The codecs of each `databaseStorages` entry: `compression` a compressor or `undefined` (`Compression.none()`), `additionalDecoders` a list of them. */
export function checkStorageCodecs(spec: Readonly<Record<string, unknown>>): void {
  const shelf = isPlain(spec.databaseStorages) ? spec.databaseStorages : {};
  for (const [name, entry] of Object.entries(shelf)) {
    const problem = isPlain(entry) ? problemOf(entry) : undefined;
    if (problem !== undefined) throw invalid(`defineConfig: databaseStorages.${name}${problem}`);
  }
}
