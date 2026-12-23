import { defineConfig } from "../../../../../src/index.js";

/** A codec that is none. */
export default defineConfig({
  databaseStorages: { "shelf-database-storage": { compression: { codecId: "x" } as never } },
});
