import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError } from "../../src/cli/errors.js";
import { openProjectSource, reachedInProject } from "../../src/cli/project-source.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

/**
 * #1467: every check and digest that reads a project's code reads it with the project's own tsconfig.json, and one it cannot take is a
 * language error with a code of its own — never a pass over code read with options that were guessed.
 */

const project = (tsconfig: string | undefined): string => {
  const root = mkdtempSync(join(tmpdir(), "agboss-1467-source-"));
  writeFileSync(join(root, "a.ts"), "export const a = 1;");
  if (tsconfig === "valid") writeProjectTsconfig(root);
  else if (tsconfig !== undefined) writeFileSync(join(root, "tsconfig.json"), tsconfig);
  return root;
};

const errorOf = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("nothing was refused");
};

const OPENERS = [
  ["openProjectSource", (root: string) => openProjectSource({ root, files: ["a.ts"] })],
  ["reachedInProject", (root: string) => reachedInProject({ root, files: ["a.ts"] })],
] as const;

describe.each(OPENERS)("%s", (_name, open) => {
  it("opens a project whose tsconfig is there", () => {
    expect(() => open(project("valid"))).not.toThrow();
  });

  it.each([
    [
      "is missing",
      undefined,
      "source.tsconfig-missing",
      "tsconfig.json: tsconfig.json is not there",
      "add a tsconfig.json at the project's root",
    ],
    [
      "does not parse",
      '{ "extends": "./base.json" }',
      "source.tsconfig-invalid",
      "tsconfig.json: Cannot read file",
      "fix the project's tsconfig.json: it has to parse whole",
    ],
  ])("a tsconfig that %s is a language error, %s", (_why, text, code, message, hint) => {
    const error = errorOf(() => open(project(text)));
    expect(error.kind).toBe("language");
    expect(error.code).toBe(code);
    expect(error.message.startsWith(message)).toBe(true);
    expect(error.advice.hint).toContain(hint);
  });

  it("an error that is no config's passes through as it is", () => {
    expect(() => open(project("valid"))).not.toThrow();
    expect(() => (open as (root: unknown) => unknown)(undefined)).toThrow(TypeError);
  });
});
