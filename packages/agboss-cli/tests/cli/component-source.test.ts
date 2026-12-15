import { relative } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { componentSourceOf } from "../../src/cli/component-source.js";
import { fixture } from "./agboss.js";

/**
 * #1651: `agboss check`'s statelessness and effect checks read one program of the components the application reaches, opened
 * once — and none at all for an application whose source never imports the framework, which can have no component.
 */

const contextIn = (cwd: string): CommandContext => ({
  command: "check",
  values: {},
  positionals: [],
  json: false,
  io: {
    stdout: { write: () => true },
    stderr: { write: () => true },
    env: {},
    cwd,
    stdinIsTTY: false,
  },
  say: () => undefined,
  warn: () => undefined,
});

describe("#1651: the component source of an application", () => {
  it("is none for an application whose reached source imports no @agboss/core: no program is opened", () => {
    // the framework's own fixture reaches the framework by relative paths: ~1,400 files, no component of a project
    expect(
      componentSourceOf(contextIn(process.cwd()), fixture("test-workflow/test.workflow.ts")),
    ).toBeUndefined();
  });

  it("holds the program, the files reached at run time and every component, named from the command's folder", () => {
    const application = fixture("cli/stateful.application.ts");
    const source = componentSourceOf(contextIn(process.cwd()), application);

    expect(source?.reached).toContain("tests/fixtures/cli/stateful.application.ts");
    expect(source?.reached).toContain("tests/fixtures/cli/stateful-helper.ts");
    expect(source?.components.map((one) => one.className)).toContain("Tally");
    expect(source?.project.files).toContain("tests/fixtures/cli/stateful.application.ts");
    expect(source?.shown("tests/fixtures/cli/stateful.application.ts")).toBe(
      relative(process.cwd(), application),
    );
    expect(
      componentSourceOf(contextIn("/"), application)?.shown(
        "tests/fixtures/cli/stateful.application.ts",
      ),
    ).toBe(relative("/", application));
  });
});
