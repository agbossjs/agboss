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

/** A codec id: 1 to 32 of `[a-z0-9-]`, and never the reserved `none`. */
const CODEC_ID = /^[a-z0-9-]{1,32}$/u;

function assertCodecId(codecId: string): void {
  if (!CODEC_ID.test(codecId) || codecId === "none")
    throw new TypeError(
      `compression codecId "${codecId}" is not 1 to 32 characters of [a-z0-9-] (and "none" is reserved)`,
    );
}

const startsWithPrefix = (bytes: Uint8Array): boolean =>
  bytes.length > PREFIX.length && Buffer.from(bytes.subarray(0, PREFIX.length)).equals(PREFIX);

/** Writes with one compressor, if any, and reads with every codec it knows: the built-ins, the rotated-out ones, its own. */
export class PayloadCodec {
  readonly #compression: PayloadCompressor | undefined;
  readonly #decoders = new Map<string, PayloadCompressor>();

  constructor(
    compression?: PayloadCompressor,
    additionalDecoders: readonly PayloadCompressor[] = [],
  ) {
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

  /** `plain` as it is stored: compressed when a compressor is set, the payload reaches its `minBytes` and it shrinks. */
  async encode(plain: Uint8Array): Promise<Uint8Array> {
    const codec = this.#compression;
    if (codec === undefined || plain.byteLength < (codec.minBytes ?? DEFAULT_MIN_BYTES))
      return plain;
    const compressed = await codec.compress(plain);
    const stored = Buffer.concat([
      PREFIX,
      Buffer.from(`${codec.codecId}:${String(plain.byteLength)}:`),
      Buffer.from(Buffer.from(compressed).toString("base64url")),
    ]);
    return stored.byteLength < plain.byteLength ? stored : plain;
  }

  /** `stored` as it was before `encode`: a payload that was not compressed comes back as it is. */
  async decode(stored: Uint8Array): Promise<Uint8Array> {
    if (!startsWithPrefix(stored)) return stored;
    const [codecId = "", declared = "", data = ""] = Buffer.from(stored.subarray(PREFIX.length))
      .toString()
      .split(":");
    const codec = this.#decoders.get(codecId);
    if (codec === undefined)
      throw new StoreError.UnknownCompressionCodec({ codec: codecId.slice(0, 32) });
    const max = codec.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
    const size = Number(declared);
    const tooLarge = () =>
      new StoreError.PayloadTooLarge({ codec: codec.codecId, maxDecompressedBytes: max });
    // the header says how much it expands to: refused before any of it is
    if (!Number.isSafeInteger(size) || size < 0) throw malformed(codec.codecId);
    if (size > max) throw tooLarge();
    let plain: Uint8Array;
    try {
      plain = await codec.decompress(Buffer.from(data, "base64url"));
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
}

const malformed = (codec: string, cause?: unknown): StoreError.UnreadableRecord =>
  new StoreError.UnreadableRecord({
    record: `compressed payload (codec ${codec})`,
    fields: "the compressed bytes or the declared size",
    ...(cause === undefined ? {} : { cause }),
  });
