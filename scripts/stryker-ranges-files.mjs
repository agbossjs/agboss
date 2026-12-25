/** The `a2a-files` shard (#1244) of `stryker.config.mjs`: the A2A file fetch, the files' options and scrub (moved here, #1356). */
export function a2aFilesShard() {
  return {
    configFile: "vitest.mutation-a2a-files.config.ts",
    // the slots (#1256) are the a2a-server shard's
    mutate: [
      "src/a2a/files/**/*.ts",
      "!src/a2a/files/a2a-file-slots.ts",
      // the files' sweep: whose ttl is up, never a live execution's (#1316)
      "src/application/file-expiry.ts",
      "src/application/file-gone-look.ts",
      // #1316: what bounds a client's downloadFile: its pool and the policy's size limit and timeout
      "src/a2a/client/a2a-download-bounds.ts",
    ],
  };
}
