import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SABOTAGES, type Attacked } from "./registry.js";
import { packageDir, PARTS } from "./run-sabotages.js";

/** #1457 AC2: what the registry of the sabotages has to say; `sabotage-1.test.ts` to `sabotage-4.test.ts` run them. */
const ATTACKED: readonly Attacked[] = [
  "S1",
  "S2",
  "S3",
  "S4",
  "S5",
  "S6",
  "S7",
  "S8",
  "S9",
  "scope-runtime",
  "dto",
  "statelessness",
];

describe("#1457 AC2: every sabotage of the language's claims is caught", () => {
  it("each guarantee has a sabotage, and no id is twice", () => {
    const ids = SABOTAGES.map((sabotage) => sabotage.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ATTACKED.filter((a) => !SABOTAGES.some((sabotage) => sabotage.attacks === a))).toEqual(
      [],
    );
  });

  it("every sabotage names a file it breaks once and witnesses that exist", () => {
    const bad = SABOTAGES.flatMap((sabotage) => {
      const path = join(packageDir(sabotage), sabotage.file);
      const text = existsSync(path) ? readFileSync(path, "utf8") : "";
      return [
        ...(text.split(sabotage.from).length === 2 ? [] : [`${sabotage.id}: from is not once`]),
        ...(sabotage.to === sabotage.from ? [`${sabotage.id}: nothing is broken`] : []),
        ...(sabotage.witnesses.length === 0 ? [`${sabotage.id}: no witness`] : []),
        ...sabotage.witnesses
          .filter((witness) => !existsSync(join(packageDir(sabotage), witness)))
          .map((witness) => `${sabotage.id}: no ${witness}`),
      ];
    });
    expect(bad).toEqual([]);
  });

  it("a file runs each part", () => {
    const files = readdirSync(new URL(".", import.meta.url)).filter((name) =>
      /^sabotage-\d+\.test\.ts$/u.test(name),
    );
    expect(files.sort()).toEqual(
      Array.from({ length: PARTS }, (_, at) => `sabotage-${String(at + 1)}.test.ts`),
    );
  });
});
