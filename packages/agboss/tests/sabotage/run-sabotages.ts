import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runProcess } from "../helpers/process.js";
import { SABOTAGES } from "./registry.js";

/**
 * #1457 AC2: each kept sabotage makes at least one witness test fail. A sabotage is applied as the file loads (never to the
 * tree) in a nested vitest of the witnesses; the run must have applied it (the mark) and failed a test — not a file that
 * did not load.
 *
 * The runs take minutes together and a file runs on one worker: they are spread over `PARTS` files, for the shards of CI.
 */
const pkg = new URL("../../", import.meta.url).pathname;
const vitest = join(pkg, "../../node_modules/vitest/vitest.mjs");
export const packageDir = (sab: { readonly package?: "agboss-cli" }): string =>
  sab.package === undefined ? pkg : join(pkg, "..", sab.package);

/** Environment without outer Vitest / V8 coverage vars so nested runs do not profile or pollute shard coverage. */
const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("VITEST") && key !== "NODE_V8_COVERAGE" && key !== "AGBOSS_COVERAGE_SHARD",
    ),
  );

/** How many files run the sabotages: `sabotage-1.test.ts` to `sabotage-4.test.ts`. */
export const PARTS = 4;

/** Runs every fourth sabotage, from the `number`th (1 to `PARTS`) on. */
export function sabotagesOfPart(number: number): void {
  const part = SABOTAGES.filter((_, at) => at % PARTS === number - 1);
  describe(`#1457 AC2: every sabotage of the language's claims is caught (${String(number)})`, () => {
    describe.each(part.map((sabotage) => [sabotage.id, sabotage] as const))("%s", (_id, sab) => {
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
}
