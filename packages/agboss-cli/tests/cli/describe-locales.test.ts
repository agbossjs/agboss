import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agbossProcess, envelope } from "./agboss.js";

/** #1757: what the examples hash to is the same whatever the locale of the process that describes them. */
const FLOW_PATTERNS = fileURLToPath(
  new URL("../../../../examples/flow-patterns/", import.meta.url),
);
const LOCALES = ["C.UTF-8", "en_US.UTF-8", "da_DK.UTF-8", "cs_CZ.UTF-8"];

interface Described {
  readonly snapshotHash: string;
  readonly workflows: readonly { readonly name: string; readonly configHash: string }[];
}

async function hashesUnder(locale: string, application: string): Promise<object> {
  const call = await agbossProcess(
    ["describe", "--json", "--application", `src/${application}.application.ts`],
    FLOW_PATTERNS,
    { LC_ALL: locale, LANG: locale },
  );
  const { result } = envelope(call) as { readonly result: Described };
  return {
    snapshotHash: result.snapshotHash,
    configHashes: result.workflows.map((one) => [one.name, one.configHash]),
  };
}

describe("the hashes of the examples", () => {
  it.each(["desk", "flow-patterns"])(
    "%s: configHash and snapshotHash are equal under four locales",
    async (application) => {
      const found: object[] = [];
      for (const locale of LOCALES) found.push(await hashesUnder(locale, application));

      expect(found[0]).toMatchObject({ snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(found).toEqual(LOCALES.map(() => found[0]));
    },
    240_000,
  );
});
