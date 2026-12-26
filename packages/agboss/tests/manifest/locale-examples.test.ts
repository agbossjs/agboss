import path from "node:path";
import { describe, expect, it } from "vitest";
import { outputOf } from "../helpers/process.js";

/**
 * #1757: `configHash` and `snapshotHash` of both in-repo example applications
 * (`flow-patterns` and `desk` — `job-scout` lives in `agbossjs/agboss-examples` per #489) are equal
 * across `C.UTF-8`, `en_US.UTF-8`, `da_DK.UTF-8`, and `cs_CZ.UTF-8`.
 */
const PROCESS = path.join(import.meta.dirname, "../fixtures/locale-order/examples-process.ts");
const FOUR_PROCESSES = 180_000;

interface Hashes {
  readonly locale: string;
  readonly snapshotHash: string;
  readonly configHashes: Readonly<Record<string, string>>;
}

const LOCALES = ["C.UTF-8", "en_US.UTF-8", "da_DK.UTF-8", "cs_CZ.UTF-8"] as const;

const EXAMPLES = [
  {
    title: "FlowPatternsApplication",
    file: "../../../../../examples/flow-patterns/src/flow-patterns.application.ts",
    exportName: "FlowPatternsApplication",
  },
  {
    title: "DeskApplication",
    file: "../../../../../examples/flow-patterns/src/desk.application.ts",
    exportName: "DeskApplication",
  },
] as const;

async function hashesUnder(locale: string, file: string, exportName: string): Promise<Hashes> {
  const output = await outputOf(process.execPath, ["--import", "tsx", PROCESS, file, exportName], {
    env: { ...process.env, LC_ALL: locale, LANG: locale },
  });
  return JSON.parse(output.trim().split("\n").at(-1) ?? "") as Hashes;
}

describe("#1757: example application hashes are independent of process locale", () => {
  for (const example of EXAMPLES) {
    it(
      `${example.title} has identical snapshotHash and configHash under C.UTF-8, en_US, da_DK, and cs_CZ`,
      async () => {
        const results = await Promise.all(
          LOCALES.map((locale) => hashesUnder(locale, example.file, example.exportName)),
        );
        const [baseline, ...rest] = results;
        expect(results.map((one) => one.locale)).toEqual(["en-US", "en-US", "da-DK", "cs-CZ"]);
        for (const result of rest) {
          expect(result.snapshotHash).toBe(baseline?.snapshotHash);
          expect(result.configHashes).toEqual(baseline?.configHashes);
        }
      },
      FOUR_PROCESSES,
    );
  }
});
