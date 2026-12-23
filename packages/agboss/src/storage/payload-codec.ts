import { minutes } from "../units/index.js";
import { StoreError } from "../core/error-families/store-errors.js";
import {
  DEFAULT_MAX_DECOMPRESSED_BYTES,
  DEFAULT_MIN_BYTES,
  type PayloadCompressor,
} from "./compression.js";
import { Compression } from "./zlib-codecs.js";

/**
 * The envelope of a compressed payload (#1661): `agboss:cmp:v1:<codecId>:<uncompressed bytes>:<base64url of the
 * compressed bytes>`, in UTF-8. Self-describing, so a reader finds the codec it was written with; a payload that was not
 * compressed is stored exactly as it was before, so a row written by 0.1.3 reads unchanged. Applied to the bytes of what is
 * stored — before the AEAD seal when there is one (`compress → encrypt`), after the open on the way back.
 */
const PREFIX = Buffer.from("agboss:cmp:v1:");
/** The same envelope with the compressed bytes as they are, for a place that holds bytes (the AEAD seal's input): no base64's third more. */
const BINARY_PREFIX = Buffer.from("agboss:cmp:v1b:");

/**
 * How long a queued root whose payload codec no worker knows waits for one that does, by default (#1689): twenty claim
 * timeouts (the 30 s lease a claim is held by), ten minutes — a rolling deployment's span. `@DatabaseStorage({ unknownCodecWait })`.
 */
export const DEFAULT_UNKNOWN_CODEC_WAIT: number = minutes(10);

/** A codec id: 1 to 32 of `[a-z0-9-]`, and never the reserved `none`. */
const CODEC_ID = /^[a-z0-9-]{1,32}$/u;

function assertCodecId(codecId: string): void {
  if (typeof codecId !== "string" || !CODEC_ID.test(codecId) || codecId === "none")
    throw new TypeError(
      `compression codecId "${codecId}" is not 1 to 32 characters of [a-z0-9-] (and "none" is reserved)`,
    );
}

const startsWith = (bytes: Uint8Array, prefix: Buffer): boolean =>
  bytes.length > prefix.length && Buffer.from(bytes.subarray(0, prefix.length)).equals(prefix);

/** Writes with one compressor, if any, and reads with every codec it knows: the built-ins, the rotated-out ones, its own. */
export class PayloadCodec {
  readonly #compression: PayloadCompressor | undefined;
  readonly #decoders = new Map<string, PayloadCompressor>();

  /** How long a queued row whose codec no worker knows waits before its root fails (`unknownCodecWait`). */
  readonly unknownWait: number;

  constructor(
    compression?: PayloadCompressor,
    additionalDecoders: readonly PayloadCompressor[] = [],
    unknownWait: number = DEFAULT_UNKNOWN_CODEC_WAIT,
  ) {
    this.unknownWait = unknownWait;
    for (const decoder of [
      Compression.zstd(),
      Compression.gzip(),
      Compression.brotli(),
      Compression.deflate(),
    ])
      this.#decoders.set(decoder.codecId, decoder);
    // later wins: a rotated-out codec over a built-in of its id, the codec in use over both
    for (const codec of [
      ...additionalDecoders,
      ...(compression === undefined ? [] : [compression]),
    ]) {
      assertCodecId(codec.codecId);
      this.#decoders.set(codec.codecId, codec);
    }
    this.#compression = compression;
  }

  /** Whether `encode` may compress at all: a codec with no compressor (compression turned off) only reads. */
  get isCompressing(): boolean {
    return this.#compression !== undefined;
  }

  /** The ids of every codec this one reads: the built-ins, the rotated-out ones and its own. */
  get knownIds(): readonly string[] {
    return [...this.#decoders.keys()];
  }

  /** The codec id a payload `encode` made is written with, read from its envelope; `undefined` when it is stored as it was. */
  codecIdOf(stored: Uint8Array): string | undefined {
    return envelopeOf(stored)?.codecId;
  }

  /**
   * Refuses a payload of `size` bytes that no reader would expand: past the compressor's `maxDecompressedBytes` (#1689), so it
   * is turned away where it is written, not stored to be refused by every reader. Nothing is compressed, nothing is refused.
   */
  assertFits(size: number): void {
    const compression = this.#compression;
    if (compression === undefined) return;
    const max = compression.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
    if (size > max)
      throw new StoreError.PayloadTooLarge({
        codec: compression.codecId,
        maxDecompressedBytes: max,
      });
  }

  /** `plain` as it is stored: compressed when a compressor is set, the payload reaches its `minBytes` and it shrinks. */
  async encode(
    plain: Uint8Array,
    options: { readonly isBinary?: boolean } = {},
  ): Promise<Uint8Array> {
    const codec = this.#compression;
    if (codec === undefined || plain.byteLength < (codec.minBytes ?? DEFAULT_MIN_BYTES))
      return plain;
    const compressed = await codec.compress(plain);
    const isBinary = options.isBinary === true;
    const stored = Buffer.concat([
      isBinary ? BINARY_PREFIX : PREFIX,
      Buffer.from(`${codec.codecId}:${String(plain.byteLength)}:`),
      isBinary
        ? Buffer.from(compressed)
        : Buffer.from(Buffer.from(compressed).toString("base64url")),
    ]);
    return stored.byteLength < plain.byteLength ? stored : plain;
  }

  /** `stored` as it was before `encode`: a payload that was not compressed comes back as it is. */
  async decode(stored: Uint8Array): Promise<Uint8Array> {
    const envelope = envelopeOf(stored);
    if (envelope === undefined) return stored;
    const codec = this.#decoders.get(envelope.codecId);
    if (codec === undefined)
      throw new StoreError.UnknownCompressionCodec({ codec: envelope.codecId.slice(0, 32) });
    return expanded(codec, envelope);
  }
}

/** A compressed payload's parts: its codec, the size it claims, its data as text (base64url) or as bytes. */
interface Envelope {
  readonly codecId: string;
  readonly declared: string;
  readonly data: Buffer;
  readonly isBinary: boolean;
}

/** The parts of `stored` when it is an envelope; `undefined` when it is a payload that was never compressed. */
function envelopeOf(stored: Uint8Array): Envelope | undefined {
  const isBinary = startsWith(stored, BINARY_PREFIX);
  if (!isBinary && !startsWith(stored, PREFIX)) return undefined;
  const body = Buffer.from(stored.subarray((isBinary ? BINARY_PREFIX : PREFIX).length));
  // `<codec>:<size>:` is ASCII; what follows is the data, as text or as bytes
  const first = body.indexOf(58);
  const second = body.indexOf(58, first + 1);
  if (second === -1) throw malformed("unknown");
  return {
    isBinary,
    codecId: body.subarray(0, first).toString(),
    declared: body.subarray(first + 1, second).toString(),
    data: body.subarray(second + 1),
  };
}

/** The payload an envelope holds, never more than the codec's `maxDecompressedBytes`, and exactly the size it claims. */
async function expanded(codec: PayloadCompressor, envelope: Envelope): Promise<Uint8Array> {
  const max = codec.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const size = Number(envelope.declared);
  const tooLarge = () =>
    new StoreError.PayloadTooLarge({ codec: codec.codecId, maxDecompressedBytes: max });
  // the header says how much it expands to: refused before any of it is (a size that is no number fails the check below)
  if (size > max) throw tooLarge();
  let plain: Uint8Array;
  try {
    const { data } = envelope;
    plain = await codec.decompress(
      envelope.isBinary ? data : Buffer.from(data.toString(), "base64url"),
    );
  } catch (error) {
    // zlib stops at `maxOutputLength`: a header that lied about its size
    if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
    throw malformed(codec.codecId, error);
  }
  // a codec of the application's own cannot be stopped half way: what it gave is checked
  if (plain.byteLength > max) throw tooLarge();
  if (plain.byteLength !== size) throw malformed(codec.codecId);
  return plain;
}

const malformed = (codec: string, cause?: unknown): StoreError.UnreadableRecord =>
  new StoreError.UnreadableRecord({
    record: `compressed payload (codec ${codec})`,
    fields: "the compressed bytes or the declared size",
    cause,
  });
