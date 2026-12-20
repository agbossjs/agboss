/**
 * #1650 — the setup file loads, once and before the first test, the modules the first execution of
 * a project's test would load inside its own 5 s: `warmExecution()` loads each lazily loaded module
 * on that path, and the list names only modules the core really loads lazily.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { loadsInFlight } from "../../src/infrastructure/clock.js";
import { warmExecution } from "../../src/testing/warm-execution.js";

const src = new URL("../../src/", import.meta.url).pathname;

function sourcesIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** The modules the given files (every source by default) load with `lazyLoad(import("…"))`, as paths under src/. */
function lazyTargets(files: readonly string[] = sourcesIn(src)): Set<string> {
  const found = new Set<string>();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/lazyLoad\(\s*import\("([^"]+)"\)/g))
      found.add(relative(src, normalize(join(dirname(file), match[1] ?? ""))));
  }
  return found;
}

const warmList = (): string[] => {
  const text = readFileSync(join(src, "testing/warm-execution.ts"), "utf8");
  return [...text.matchAll(/lazyLoad\(import\("\.\.\/([^"]+)"\)\)/g)].map((m) =>
    (m[1] ?? "").replace(/\.js$/, ".ts"),
  );
};

/**
 * #1698: the files whose lazy loads every test application pays on its start or its first execution
 * (measured: the first test of a file loaded these after the setup file had warmed the rest).
 */
const STARTUP_LAZY_SITES = [
  "app/cancel-parts.ts",
  "application/root-worker-start.ts",
  "application/stream-recording-setup.ts",
  "infrastructure/sqlite/sqlite-child-execution-queue.repository.ts",
  "infrastructure/sqlite/sqlite-erasure-leases.ts",
  "infrastructure/sqlite/sqlite-root-execution-queue.repository.ts",
];

describe("#1650: the warm-up of the first execution", () => {
  it("AC1: loads every module it names and leaves no load in flight", async () => {
    await warmExecution();

    expect(loadsInFlight()).toEqual([]);
  });

  it("AC1: names only modules that the core loads lazily, each once", () => {
    const lazy =
      lazyTargets().size > 0
        ? new Set([...lazyTargets()].map((t) => t.replace(/\.js$/, ".ts")))
        : new Set<string>();
    const named = warmList();

    expect(named.length).toBeGreaterThan(10);
    expect(new Set(named).size).toBe(named.length);
    expect(named.filter((path) => !lazy.has(path))).toEqual([]);
  });

  it("#1698: warms every module that a test application's start loads lazily", () => {
    const named = new Set(warmList());
    const startup = [...lazyTargets(STARTUP_LAZY_SITES.map((site) => join(src, site)))].map(
      (target) => target.replace(/\.js$/, ".ts"),
    );

    expect(startup.length).toBeGreaterThanOrEqual(6);
    expect(startup.filter((path) => !named.has(path))).toEqual([]);
  });
});
