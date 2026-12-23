import { promisify } from "node:util";
import type { BrotliOptions, ZlibOptions } from "node:zlib";
import { lazyLoad } from "../infrastructure/clock.js";
import {
  DEFAULT_MAX_DECOMPRESSED_BYTES,
  DEFAULT_MIN_BYTES,
  type BrotliCodecOptions,
  type PayloadCompressor,
  type ZlibCodecOptions,
} from "./compression.js";

/** The built-in codecs of `Compression` (#1661): Node's own `node:zlib`, loaded on first use, no dependency. */

type Zlib = typeof import("node:zlib");
type Convenience = (buffer: Uint8Array, options: object) => Promise<Buffer>;

/** `zlib.<name>` as a promise, from the lazily loaded module (a codec that is never used loads nothing). */
const call = async (name: string, buffer: Uint8Array, options: object): Promise<Uint8Array> => {
  const zlib = await lazyLoad(import("node:zlib"));
  const method = promisify(zlib[name as keyof Zlib] as (...args: never[]) => void) as Convenience;
  return method(buffer, options);
};

interface Spec {
  readonly codecId: string;
  readonly compress: string;
  readonly decompress: string;
  /** The write options of a level (or a quality). */
  readonly writing: (zlib: Zlib, level: number | undefined) => ZlibOptions | BrotliOptions;
}

const SPECS = {
  zstd: {
    codecId: "zstd",
    compress: "zstdCompress",
    decompress: "zstdDecompress",
    writing: (zlib, level) => ({
      params: { [zlib.constants.ZSTD_c_compressionLevel]: level ?? 3 },
    }),
  },
  gzip: {
    codecId: "gzip",
    compress: "gzip",
    decompress: "gunzip",
    writing: (_zlib, level) => ({ level: level ?? 6 }),
  },
  deflate: {
    codecId: "deflate",
    compress: "deflate",
    decompress: "inflate",
    writing: (_zlib, level) => ({ level: level ?? 6 }),
  },
  brotli: {
    codecId: "brotli",
    compress: "brotliCompress",
    decompress: "brotliDecompress",
    writing: (zlib, quality) => ({
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality ?? 4 },
    }),
  },
} as const satisfies Record<string, Spec>;

/** A built-in codec: it expands at most `maxDecompressedBytes`, and says so where `zlib` refuses a larger output. */
function builtIn(
  spec: Spec,
  options: {
    readonly level?: number | undefined;
    readonly minBytes?: PayloadCompressor["minBytes"];
    readonly maxDecompressedBytes?: PayloadCompressor["maxDecompressedBytes"];
  },
): PayloadCompressor {
  const maxDecompressedBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  return {
    codecId: spec.codecId,
    minBytes: options.minBytes ?? DEFAULT_MIN_BYTES,
    maxDecompressedBytes,
    compress: async (plain) =>
      call(spec.compress, plain, spec.writing(await lazyLoad(import("node:zlib")), options.level)),
    // `maxOutputLength` stops the expansion itself: a payload that claims 5 MB and holds 100 MB is never held whole
    decompress: (compressed) =>
      call(spec.decompress, compressed, { maxOutputLength: maxDecompressedBytes }),
  };
}

/** The built-in codecs of the application's `Compression`. */
export const Compression = {
  /** No compression (the default): payloads are stored as they are, plain and readable in a database client. */
  none: (): undefined => undefined,
  /** Zstandard (`node:zlib`, Node 22.15 and later): the best ratio for its speed on repetitive numbers; level default 3. */
  zstd: (options: ZlibCodecOptions = {}): PayloadCompressor => builtIn(SPECS.zstd, options),
  /** gzip (`node:zlib`): the one every tool reads; level default 6. */
  gzip: (options: ZlibCodecOptions = {}): PayloadCompressor => builtIn(SPECS.gzip, options),
  /** Brotli (`node:zlib`): a better ratio for text, slower; quality default 4. */
  brotli: (options: BrotliCodecOptions = {}): PayloadCompressor =>
    builtIn(SPECS.brotli, { ...options, level: options.quality }),
  /** deflate (`node:zlib`): level default 6. */
  deflate: (options: ZlibCodecOptions = {}): PayloadCompressor => builtIn(SPECS.deflate, options),
};
