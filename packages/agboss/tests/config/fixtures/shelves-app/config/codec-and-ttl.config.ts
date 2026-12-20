import { defineConfig } from "../../../../../src/index.js";
import { Compression } from "../../../../../src/storage/zlib-codecs.js";
import { hours } from "../../../../../src/units/index.js";

/** A codec and a keep time together: the keep time still goes through the schema. */
export default defineConfig({
  databaseStorages: {
    "shelf-database-storage": { auditLogTtl: hours(2), compression: Compression.brotli() },
  },
});
