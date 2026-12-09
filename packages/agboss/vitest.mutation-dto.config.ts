import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the DTOs: the declarations, the schema, validation and hydration, the redaction (#1457, shard `dto` of `stryker.config.mjs`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/dto/*.test.ts",
      "tests/flow/dto-wrappers.test.ts",
      // the polymorphic list and its ambiguity rule, the file DTO's rule, redaction of a DTO value
      "tests/flow/variadic-list-of-1288.test.ts",
      "tests/a2a/files/{a2a-file-units,a2a-nested-file-rule}.test.ts",
      "tests/a2a/files/mutation/a2a-file-{dto,tier}-pins.test.ts",
      "tests/isolation/redaction.test.ts",
      "tests/pii/final-output-sensitive.test.ts",
    ],
    // runs the built `dist`, which no mutant of `src` reaches
    exclude: ["tests/dto/tsc-build.test.ts"],
  },
});
