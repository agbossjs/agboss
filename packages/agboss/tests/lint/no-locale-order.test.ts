/**
 * #1757 AC4: a bare one-argument `.localeCompare(other)` sorts by the process locale, so
 * `configHash`, `snapshotHash` and generated files vary across machines. The repo's
 * `repo/no-locale-order` rule fails the gate in the hashed folders and names `byName`.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { lintText } from "../helpers/lint.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const RULE = "repo/no-locale-order";

async function findings(code: string, path: string): Promise<string[]> {
  return (await lintText(code, `${root}${path}`, { cwd: root }))
    .filter((message) => message.ruleId === RULE)
    .map((message) => message.message);
}

/** The first lint of a project pays the type-aware program's cold build on a loaded CI runner. */
const COLD_LINT_TIMEOUT = 300_000;

describe("repo/no-locale-order (#1757 AC4)", () => {
  it(
    "flags bare one-argument localeCompare calls in hashed folders and names byName",
    async () => {
      const found = await findings(
        "export const compare = (a: string, b: string): number => a.localeCompare(b);\n",
        "packages/agboss/src/describe/expected-bounds.ts",
      );

      expect(found).toHaveLength(1);
      expect(found[0]).toContain("byName");
    },
    COLD_LINT_TIMEOUT,
  );

  it(
    "allows localeCompare calls with an explicit locale",
    async () => {
      const found = await findings(
        'export const compare = (a: string, b: string): number => a.localeCompare(b, "en");\n',
        "packages/agboss/src/flow/analyse/rules/depth.ts",
      );

      expect(found).toEqual([]);
    },
    COLD_LINT_TIMEOUT,
  );

  it(
    "does not flag bare localeCompare calls outside the hashed folders",
    async () => {
      const found = await findings(
        "export const compare = (a: string, b: string): number => a.localeCompare(b);\n",
        "packages/agboss/src/config/config-files.ts",
      );

      expect(found).toEqual([]);
    },
    COLD_LINT_TIMEOUT,
  );
});
