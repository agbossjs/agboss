import { defineConfig } from "../../../../../src/index.js";

/** Decoders that are no list of codecs. */
export default defineConfig({
  databaseStorages: { "shelf-database-storage": { additionalDecoders: "gzip" as never } },
});
