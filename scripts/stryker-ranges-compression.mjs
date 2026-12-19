// The mutation shard of the payload compression (#1661), apart from stryker-ranges.mjs, which holds the file-size limit.
/**
 * The `storage-compression` shard (#1661): the lossless payload codec of a checkpoint — the envelope, the codecs (the
 * built-ins over `node:zlib` and a custom one), the bound on what a payload may expand to and the wrappers that compress
 * before the seal and decompress after the open. A payload that is lost, cut or expanded without a bound is a customer's
 * paused execution that does not resume or a memory bomb in the recovery path: no mutant lives.
 */
export function storageCompressionShard() {
  return {
    configFile: "vitest.mutation-storage-compression.config.ts",
    mutate: [
      "src/storage/compression.ts",
      "src/storage/payload-codec.ts",
      "src/storage/zlib-codecs.ts",
      "src/app/compressing-checkpointer.ts",
    ],
  };
}
