import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { outputOf } from "../helpers/process.js";

/**
 * #1757: a build is one build whatever the locale of the process that signs it, starts it or continues its executions. Danish
 * sorts `aa` after `z`: every test first shows that its two processes do have different locales.
 */
const PROCESS = path.join(import.meta.dirname, "../fixtures/locale-order/process.ts");
const TWO_PROCESSES = 120_000;

async function ran(locale: string, ...args: readonly string[]): Promise<Record<string, unknown>> {
  const output = await outputOf(process.execPath, ["--import", "tsx", PROCESS, ...args], {
    env: { ...process.env, LC_ALL: locale, LANG: locale },
  });
  return JSON.parse(output.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
}

const temporaryFile = (name: string): string =>
  path.join(mkdtempSync(path.join(tmpdir(), "agboss-locale-")), name);

describe("one build under two locales", () => {
  it(
    "AC1: a build signed under C.UTF-8 is attested under da_DK.UTF-8, its hashes equal",
    async () => {
      const file = temporaryFile("sealed.json");
      const sealed = await ran("C.UTF-8", "seal", file);
      const started = await ran("da_DK.UTF-8", "start", file);

      expect([sealed.locale, started.locale]).toEqual(["en-US", "da-DK"]);
      expect(started).toEqual({ ...sealed, locale: "da-DK", start: "attested" });
    },
    TWO_PROCESSES,
  );

  it(
    "two pods register as one build, and each continues an execution of the other",
    async () => {
      const database = temporaryFile("pods.sqlite");
      const english = await ran("C.UTF-8", "pause", database);
      const danish = await ran("da_DK.UTF-8", "pause", database);
      const byDanish = await ran("da_DK.UTF-8", "answer", database, String(english.pauseId));
      const byEnglish = await ran("C.UTF-8", "answer", database, String(danish.pauseId));

      expect([english.locale, danish.locale]).toEqual(["en-US", "da-DK"]);
      expect([byDanish.status, byEnglish.status]).toEqual(["finished", "finished"]);
      expect(danish.build).toEqual(english.build);
      expect(english.build).toMatchObject({ buildSequence: 1 });
    },
    2 * TWO_PROCESSES,
  );

  it(
    "pauses and answers the two-output child workflow (PickStart) across C.UTF-8 and da_DK.UTF-8",
    async () => {
      const database = temporaryFile("pick-pods.sqlite");
      const english = await ran("C.UTF-8", "pause", database, "PickStart");
      const danish = await ran("da_DK.UTF-8", "pause", database, "PickStart");
      const byDanish = await ran("da_DK.UTF-8", "answer", database, String(english.pauseId));
      const byEnglish = await ran("C.UTF-8", "answer", database, String(danish.pauseId));

      expect([english.locale, danish.locale]).toEqual(["en-US", "da-DK"]);
      expect([byDanish.status, byEnglish.status]).toEqual(["finished", "finished"]);
      expect(danish.build).toEqual(english.build);
      expect(english.build).toMatchObject({ buildSequence: 1 });
    },
    2 * TWO_PROCESSES,
  );
});
