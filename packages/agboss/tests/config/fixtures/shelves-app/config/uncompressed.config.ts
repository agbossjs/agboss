import { defineConfig } from "../../../../../src/index.js";

/** The declared compression switched off for this profile (what `Compression.none()` is: `undefined`): rows stay plain JSON. */
export default defineConfig({
  databaseStorages: { "shelf-database-storage": { compression: undefined } },
});
