/**
 * #1610 AC4: `agboss/no-raw-console` flags the global `console` in a project's `src/` — a component
 * logs through `StepLogger` — and lets a logger class, a class marked `@AllowAmbientEffects`, a local
 * `console` and every test file through; `recommended` carries it as a warning.
 */
import { TSESLint } from "@typescript-eslint/utils";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";
import { agbossPlugin } from "../../src/eslint/index.js";

const linter = new TSESLint.Linter({ configType: "flat" });

/** The messages of the rule for `code` as the file `path`. */
function findings(code: string, path = "src/desk/desk.tool.ts"): string[] {
  return linter
    .verify(
      code,
      [
        {
          files: ["**/*.ts"],
          languageOptions: { parser: tseslint.parser },
          plugins: { agboss: agbossPlugin },
          rules: { "agboss/no-raw-console": "error" },
        },
      ],
      path,
    )
    .map((message) => message.message);
}

describe("AC4: agboss/no-raw-console", () => {
  it("AC4: flags log, warn, error, info and debug, in a class and in a helper", () => {
    const found = findings(
      [
        "export class DeskTool {",
        "  run(): void { console.log(1); console.warn(2); console.error(3); }",
        "}",
        "export const helper = (): void => { console.info(4); console.debug(5); };",
      ].join("\n"),
    );

    expect(found).toHaveLength(5);
    expect(found[0]).toContain("StepLogger");
    expect(found[0]).toContain("console.log");
  });

  it("AC4: a class that extends Logger, and one marked @AllowAmbientEffects, may write to the console", () => {
    expect(
      findings(
        [
          "export class MyLogger extends Logger { write(): void { console.log(1); } }",
          '@AllowAmbientEffects({ reason: "a CLI banner" })',
          "export class Banner { run(): void { console.log(2); } }",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("AC4: a local console is the project's own", () => {
    expect(
      findings(
        "export const f = (console: { log(x: number): void }): void => { console.log(1); };",
      ),
    ).toEqual([]);
  });

  it("AC4: test files are ignored", () => {
    for (const path of ["src/desk/desk.test.ts", "tests/desk.test.ts", "src/x.spec.ts"])
      expect(findings("console.log(1);", path), path).toEqual([]);
  });

  it("AC4: the recommended config warns on it in src/, not in tests", () => {
    const block = agbossPlugin.configs.recommended.find(
      (one) => one.name === "agboss/recommended-src",
    );

    expect(block?.rules?.["agboss/no-raw-console"]).toBe("warn");
    expect(block?.ignores).toContain("src/**/*.test.ts");
  });
});
