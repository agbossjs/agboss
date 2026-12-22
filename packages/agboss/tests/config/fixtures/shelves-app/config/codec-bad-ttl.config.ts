import { defineConfig } from "../../../../../src/index.js";
import { Compression } from "../../../../../src/storage/zlib-codecs.js";

/** A codec beside a keep time that is no duration: refused by the schema, not skipped because a codec is there. */
export default defineConfig({
  databaseStorages: {
    "shelf-database-storage": { auditLogTtl: -5 as never, compression: Compression.zstd() },
  },
});
