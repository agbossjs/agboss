import { defineConfig } from "../../../../../src/index.js";

/** A codec whose id may not be written (`none` is reserved). */
export default defineConfig({
  databaseStorages: {
    "shelf-database-storage": {
      compression: { codecId: "none", compress: (plain) => plain, decompress: (plain) => plain },
    },
  },
});
