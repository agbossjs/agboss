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

/** The modules some file loads with `lazyLoad(import("…"))`, as paths under src/. */
function lazyTargets(): Set<string> {
  const found = new Set<string>();
  for (const file of sourcesIn(src)) {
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
});
