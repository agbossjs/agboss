/** #1609: an incremental mutation run tests again every mutant the cached run did not see die. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { outputOf, runNode } from "../helpers/process.js";

const SCRIPT = fileURLToPath(
  new URL("../../../../scripts/mutation-forget-survivors.mjs", import.meta.url),
);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = async (path: string): Promise<string> => (await runNode([SCRIPT, path])).stdout;
const fresh = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "forget-"));
  dirs.push(dir);
  return join(dir, "incremental.json");
};

describe("#1609: mutation-forget-survivors", () => {
  it("drops survivors, uncovered and errored mutants and keeps the rest", async () => {
    const path = fresh();
    const statuses = ["Killed", "Survived", "NoCoverage", "RuntimeError", "Timeout", "Ignored"];
    const mutants = statuses.map((status, id) => ({ id: String(id), status }));
    writeFileSync(path, JSON.stringify({ files: { "src/a.ts": { mutants } }, testFiles: {} }));

    expect(await run(path)).toContain("forgot 3 mutants");

    const after = JSON.parse(readFileSync(path, "utf8")) as {
      files: Record<string, { mutants: { status: string }[] }>;
    };
    expect(after.files["src/a.ts"]?.mutants.map((mutant) => mutant.status)).toEqual([
      "Killed",
      "Timeout",
      "Ignored",
    ]);
  });

  it("does nothing on a cold start", async () => {
    expect(await run(fresh())).toBe("");
  });
});
