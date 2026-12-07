import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runProcess } from "../helpers/process.js";
import { SABOTAGES, type Attacked } from "./registry.js";

/**
 * #1457 AC2: each kept sabotage makes at least one witness test fail. A sabotage is applied as the file loads (never to the
 * tree) in a nested vitest of the witnesses; the run must have applied it (the mark) and failed a test — not a file that
 * did not load.
 */
const pkg = new URL("../../", import.meta.url).pathname;
const vitest = join(pkg, "../../node_modules/vitest/vitest.mjs");
const packageDir = (sab: { readonly package?: "agboss-cli" }): string =>
  sab.package === undefined ? pkg : join(pkg, "..", sab.package);

/** Environment without outer Vitest / V8 coverage vars so nested runs do not profile or pollute shard coverage. */
const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("VITEST") && key !== "NODE_V8_COVERAGE" && key !== "AGBOSS_COVERAGE_SHARD",
    ),
  );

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

  describe.each(SABOTAGES.map((sabotage) => [sabotage.id, sabotage] as const))("%s", (_id, sab) => {
    it(`breaks ${sab.attacks} and a witness fails`, { timeout: 240_000 }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "agboss-sabotage-"));
      const mark = join(dir, "applied");
      try {
        const run = await runProcess(
          process.execPath,
          [
            vitest,
            "run",
            "--config",
            "vitest.sabotage.config.ts",
            "--bail=1",
            "--maxWorkers=1",
            "--no-file-parallelism",
            ...sab.witnesses,
          ],
          {
            cwd: packageDir(sab),
            env: {
              ...cleanEnv(),
              NO_COLOR: "1",
              FORCE_COLOR: "0",
              SABOTAGE_FILE: join(packageDir(sab), sab.file),
              SABOTAGE_FROM: sab.from,
              SABOTAGE_TO: sab.to,
              SABOTAGE_MARK: mark,
            },
          },
        );
        const out = `${run.stdout}\n${run.stderr}`;
        expect(existsSync(mark), "the sabotage was applied").toBe(true);
        expect(out).toMatch(/Tests +(?:\d+ passed \| )?\d+ failed/u);
        expect(run.status).not.toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
