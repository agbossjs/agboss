/**
 * #1615: vitest's `test.extend`, so `testWith` too, does not take over the limit of a `describe`: its tests keep the
 * config's 20 s, and a loaded machine gives up a trial that was said to have minutes. The limit goes to the test itself, or
 * to the file (`vi.setConfig({ testTimeout })`).
 */
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const tests = fileURLToPath(new URL("..", import.meta.url));

/** A `describe` given a limit, before its body begins. */
const LIMITED = /\bdescribe\((?:(?!=>)[^])*?\{ timeout: /;
const isDeaf = (text: string): boolean => /\btestWith\(/.test(text) && LIMITED.test(text);

describe("#1615: the limit of a testWith test", () => {
  it("is never left to the describe around it", () => {
    const files = globSync("**/*.test.ts", { cwd: tests }).filter(
      (file) => !file.startsWith("lint/"),
    );

    expect(files.length).toBeGreaterThan(500);
    expect(files.filter((file) => isDeaf(readFileSync(`${tests}/${file}`, "utf8")))).toEqual([]);
  });

  it("the check sees a planted one, and leaves a poll's bound and a test's own limit", () => {
    const app = "const test = testWith(App);\n";
    expect(isDeaf(`${app}describe(\n  "a",\n  { timeout: 9 },\n  () => {});`)).toBe(true);
    expect(isDeaf(`${app}describe("a", () => { test("b", { timeout: 9 }, run); });`)).toBe(false);
    expect(isDeaf(`${app}describe("a", () => { expect.poll(read, { timeout: 9 }); });`)).toBe(
      false,
    );
  });
});
