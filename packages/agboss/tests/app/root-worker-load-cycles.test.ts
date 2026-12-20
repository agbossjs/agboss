/**
 * #1614: an instance loads the root workers and their eligibility at once (two lazy imports, `root-worker-start.ts`).
 * Vitest's module runner evaluates a module's imports one `await` at a time and sees a cycle only on its own import
 * stack or between two modules: two loads that enter one cycle of three or more modules from different sides each
 * wait for the module the other is evaluating, and never answer (frame → interrupt-cleanup → handed-over → frame
 * did). Node's own loader links first and evaluates without a turn between modules, so the built package never
 * waited — the hang was the test runner's; the cycle is what this keeps out.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const src = new URL("../../src", import.meta.url).pathname;

/** The modules `file` imports for their values (`import type` and type-only braces are erased, so they load nothing). */
function valueImportsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const found: string[] = [];
  const statement =
    /^(?:import|export)\s+(?!type\s)([\s\S]*?)\s*from\s+"(\.[^"]+)"|^import\s+"(\.[^"]+)"/gm;
  for (const match of text.matchAll(statement)) {
    const names = match[1]?.trim() ?? "";
    const onlyTypes =
      /^\{[^}]*\}$/.test(names) &&
      names
        .slice(1, -1)
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== "")
        .every((name) => name.startsWith("type "));
    const target = match[2] ?? match[3];
    if (onlyTypes || target === undefined) continue;
    const path = resolve(dirname(file), target.replace(/\.js$/, ".ts"));
    if (existsSync(path)) found.push(path);
  }
  return found;
}

function graphOf(): Map<string, string[]> {
  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"))
    .map((file) => join(src, file));
  return new Map(files.map((file) => [file, valueImportsOf(file)]));
}

function reachedFrom(graph: Map<string, string[]>, start: string): Set<string> {
  const seen = new Set([start]);
  const pending = [start];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const imported of graph.get(next) ?? []) {
      if (seen.has(imported)) continue;
      seen.add(imported);
      pending.push(imported);
    }
  }
  return seen;
}

/** The import cycles of three or more modules among `within` (strongly connected components, Tarjan). */
function cyclesAmong(graph: Map<string, string[]>, within: Set<string>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const lower = (file: string, value: number): void => {
    low.set(file, Math.min(low.get(file) ?? value, value));
  };
  const visit = (file: string): void => {
    index.set(file, index.size);
    low.set(file, index.size - 1);
    stack.push(file);
    for (const imported of (graph.get(file) ?? []).filter((one) => within.has(one))) {
      if (!index.has(imported)) visit(imported);
      if (stack.includes(imported)) lower(file, low.get(imported) ?? 0);
    }
    if (low.get(file) !== index.get(file)) return;
    const component = stack.splice(stack.indexOf(file));
    if (component.length >= 3) cycles.push(component.map((one) => relative(src, one)).sort());
  };
  for (const file of within) if (!index.has(file)) visit(file);
  return cycles;
}

describe("#1614: the root workers' two lazy loads share no import cycle", () => {
  it("no cycle of three or more modules is reached by both root-workers.ts and root-eligibility.ts", () => {
    const graph = graphOf();
    const workers = reachedFrom(graph, join(src, "app/remote/root-workers.ts"));
    const eligibility = reachedFrom(graph, join(src, "app/remote/root-eligibility.ts"));
    const shared = new Set([...workers].filter((file) => eligibility.has(file)));

    expect(cyclesAmong(graph, shared)).toEqual([]);
  });

  it("the interrupt cleanups of a frame tell a hand-over without importing the frame back", () => {
    const graph = graphOf();

    expect(reachedFrom(graph, join(src, "flow/context/interrupt-cleanup.ts"))).not.toContain(
      join(src, "flow/context/frame.ts"),
    );
  });
});
