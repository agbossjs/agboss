import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * The vitest of one sabotage (#1457): the witnesses run with ONE deliberately broken line of the source — the sabotage named by
 * `SABOTAGE_FILE`, `SABOTAGE_FROM` and `SABOTAGE_TO` is applied to the file as vite loads it (the tree is never edited), and the
 * run says it was applied by writing `SABOTAGE_MARK`. `tests/sabotage/sabotage.test.ts` starts it; a witness that does not fail
 * under the sabotage is a guarantee the tests do not hold.
 */
const file = process.env.SABOTAGE_FILE;
const from = process.env.SABOTAGE_FROM;
const to = process.env.SABOTAGE_TO;
const mark = process.env.SABOTAGE_MARK;

/** The vite plugin that breaks one place of one file as it loads (`agboss-cli` has its own config that uses it). */
export const sabotagePlugin = {
  name: "sabotage",
  enforce: "pre" as const,
  transform(code: string, id: string): string | undefined {
    if (file === undefined || from === undefined || to === undefined) return undefined;
    if (resolve(id) !== resolve(file)) return undefined;
    if (code.split(from).length !== 2)
      throw new Error(`sabotage: the text to break is not once in ${file}`);
    if (mark !== undefined) writeFileSync(mark, readFileSync(file, "utf8").length.toString());
    return code.replace(from, () => to);
  },
};

export default defineConfig({
  plugins: [sabotagePlugin],
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/**/*.test.ts"],
    // the nested run never runs the sabotage suite itself, nor the files of another package's fixtures
    exclude: ["tests/sabotage/**", "tests/fixtures/contracts/**", "node_modules/**"],
    // reports a failure, never a coverage threshold
    coverage: { enabled: false },
  },
});
