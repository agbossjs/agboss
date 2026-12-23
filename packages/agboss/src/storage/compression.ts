import type { Bytes } from "../units/index.js";
import { kilobytes, megabytes } from "../units/index.js";

/**
 * Pluggable lossless payload compression (#1661): `@DatabaseStorage({ compression })` takes a `PayloadCompressor`, the
 * checkpoint a run writes is compressed before it is sealed (`compress → encrypt`, never the other way: ciphertext does not
 * compress) and opened, then decompressed, on the way back. The live scope and the checkpoint a node reads are never
 * touched: only the bytes the store keeps are smaller.
 */
export interface PayloadCompressor {
  /** Stable codec identifier: 1 to 32 characters of `[a-z0-9-]`; `"none"` is reserved. Written into every compressed payload. */
  readonly codecId: string;
  /** The smallest payload (UTF-8 bytes) that is compressed; default 4 KB. A payload that does not shrink is stored raw. */
  readonly minBytes?: Bytes;
  /** The most a payload may expand to when read (default 32 MB): past it, `StoreError.PayloadTooLarge`. */
  readonly maxDecompressedBytes?: Bytes;
  compress(plain: Uint8Array): Uint8Array | Promise<Uint8Array>;
  decompress(compressed: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

/** The options of `Compression.zstd`, `.gzip` and `.deflate`. */
export interface ZlibCodecOptions {
  /** The codec's compression level (zstd default 3, gzip and deflate 6). */
  readonly level?: number;
  readonly minBytes?: Bytes;
  readonly maxDecompressedBytes?: Bytes;
}

/** The options of `Compression.brotli`. */
export interface BrotliCodecOptions {
  /** Brotli's quality, 0 to 11 (default 4). */
  readonly quality?: number;
  readonly minBytes?: Bytes;
  readonly maxDecompressedBytes?: Bytes;
}

/** The default of `PayloadCompressor.minBytes`. */
export const DEFAULT_MIN_BYTES: Bytes = kilobytes(4);
/** The default of `PayloadCompressor.maxDecompressedBytes`. */
export const DEFAULT_MAX_DECOMPRESSED_BYTES: Bytes = megabytes(32);
