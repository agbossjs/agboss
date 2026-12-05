import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { writeCasesSchema } from "../../src/cli/check-eval-suites.js";
import type { CommandContext } from "../../src/cli/context.js";

/** #888: `agboss check` writes `.agboss/schemas/<suite>.eval-cases.schema.json` of the project, only when it differs. */
describe("writeCasesSchema", () => {
  const project = (): {
    root: string;
    context: CommandContext;
    found: Parameters<typeof writeCasesSchema>[1];
  } => {
    const root = mkdtempSync(join(tmpdir(), "agboss-888-schema-"));
    writeFileSync(join(root, "package.json"), "{}");
    mkdirSync(join(root, "eval-suites"));
    const found = asFixture<Parameters<typeof writeCasesSchema>[1]>({
      name: "desk-eval-suite",
      file: join(root, "eval-suites", "desk.eval-suite.ts"),
    });
    return { root, context: asFixture<CommandContext>({ io: { cwd: root } }), found };
  };

  it("writes the schema once and leaves an unchanged file alone", () => {
    const { root, context, found } = project();
    const file = join(root, ".agboss", "schemas", "desk-eval-suite.eval-cases.schema.json");
    expect(writeCasesSchema(context, found, { title: "x" })).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ title: "x" });
    const before = statSync(file).mtimeMs;
    expect(writeCasesSchema(context, found, { title: "x" })).toBeUndefined();
    expect(statSync(file).mtimeMs).toBe(before);
    expect(writeCasesSchema(context, found, { title: "y" })).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ title: "y" });
  });

  it("a folder that cannot be written is a warning, never a crash", () => {
    const { root, context, found } = project();
    mkdirSync(join(root, ".agboss"));
    chmodSync(join(root, ".agboss"), 0o500);
    const warning = writeCasesSchema(context, found, { title: "x" });
    chmodSync(join(root, ".agboss"), 0o700);
    expect(warning?.code).toBe("eval.schema-not-written");
  });
});
