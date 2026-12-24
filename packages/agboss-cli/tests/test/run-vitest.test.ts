import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runVitest } from "../../src/test/run-vitest.js";

/** #1625 (review of #1830): a target is a filter for the runner and never one of its options, whatever it is called. */

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agboss-filters-"));
  mkdirSync(join(root, "node_modules"));
  const vitest = dirname(createRequire(import.meta.url).resolve("vitest/package.json"));
  symlinkSync(vitest, join(root, "node_modules/vitest"));
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "vitest.config.mjs"), "export default {};\n");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const testFile = (path: string, body: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(
    join(root, path),
    `import { expect, it } from "vitest";\nit("runs", () => { ${body} });\n`,
  );
};

async function filesRun(filters: readonly string[]): Promise<string[]> {
  const { report } = await runVitest(root, filters, process.env, undefined, () => undefined);
  const { testResults } = JSON.parse(report ?? "{}") as { testResults: { name: string }[] };
  return testResults.map(({ name }) => name.split(/agboss-filters-[^/]+\//u)[1] ?? name).sort();
}

describe("the filters the runner is given", () => {
  it("one that reads like an option rewrites no snapshot of the project", async () => {
    testFile("a.test.ts", "expect(1).toMatchInlineSnapshot(`2`);");

    await runVitest(root, ["--update", "a.test.ts"], process.env, undefined, () => undefined);

    expect(readFileSync(join(root, "a.test.ts"), "utf8")).toContain("`2`");
  });

  it("a folder whose name begins with a dash is that folder, and no other test runs", async () => {
    testFile("a.test.ts", "expect(1).toBe(1);");
    testFile("--update/b.test.ts", "expect(1).toBe(1);");

    expect(await filesRun(["--update"])).toEqual(["--update/b.test.ts"]);
    expect(await filesRun(["a.test.ts"])).toEqual(["a.test.ts"]);
  });
});
