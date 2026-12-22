import { defineConfig } from "../../../../../src/index.js";
import { Compression } from "../../../../../src/storage/zlib-codecs.js";

/** The declared gzip replaced by zstd; the codecs a rotation still reads are listed. */
export default defineConfig({
  databaseStorages: {
    "shelf-database-storage": {
      compression: Compression.zstd(),
      additionalDecoders: [Compression.gzip()],
    },
  },
});
