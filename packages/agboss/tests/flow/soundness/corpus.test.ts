import fc from "fast-check";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluate } from "./evaluate.js";
import { programOf, tapeArbitrary } from "./generate.js";
import type { Program } from "./program.js";

/**
 * #1456: the conformance corpus — programs with the diagnostics `check` gives them, published with
 * the specification (#1455): an implementation of the language agrees on every entry. The test replays
 * each entry; `SOUNDNESS_WRITE_CORPUS=1` writes the file again from the generator (seed 1456), one program
 * per distinct verdict and set of codes, the smallest first.
 */

const FILE = new URL("./corpus/conformance.json", import.meta.url);

interface Entry {
  readonly name: string;
  readonly verdict: string;
  readonly codes: readonly string[];
  readonly program: Program;
}

const size = (program: Program): number => JSON.stringify(program).length;

describe("#1456 conformance corpus", () => {
  if (process.env.SOUNDNESS_WRITE_CORPUS === "1") {
    it("writes the corpus", async () => {
      const best = new Map<string, Entry>();
      const tapes = fc.sample(tapeArbitrary, { seed: 1456, numRuns: 400 });
      for (const [index, tape] of tapes.entries()) {
        const program = programOf(tape, `corpus${String(index)}`);
        const result = await evaluate(program, { runtimeScripts: 0 });
        const key = `${result.verdict}|${result.codes.join(",")}`;
        const known = best.get(key);
        if (known === undefined || size(program) < size(known.program))
          best.set(key, { name: key, verdict: result.verdict, codes: result.codes, program });
      }
      const entries = [...best.values()].sort((a, b) => a.name.localeCompare(b.name));
      writeFileSync(FILE, `${JSON.stringify(entries, null, 1)}\n`);
      expect(entries.length).toBeGreaterThan(3);
    });
    return;
  }

  const entries = JSON.parse(readFileSync(FILE, "utf8")) as readonly Entry[];

  it("has entries of every verdict", () => {
    expect(new Set(entries.map((entry) => entry.verdict))).toEqual(
      new Set(["accepted", "rejected-data", "rejected-other"]),
    );
  });

  for (const entry of entries) {
    it(entry.name, async () => {
      const result = await evaluate(entry.program, { runtimeScripts: 2 });
      expect({ verdict: result.verdict, codes: result.codes }).toEqual({
        verdict: entry.verdict,
        codes: entry.codes,
      });
      expect(result.problems).toEqual([]);
    });
  }
});
