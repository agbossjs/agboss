import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { renamesOf } from "../../src/eval/migrate-cases-renames.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

/** #1031 Decision 134: the rename map is read fail-closed. */
const dir = mkdtempSync(join(tmpdir(), "agboss-rename-map-"));
const contextOf = (values: Record<string, unknown>): CommandContext =>
  asFixture<CommandContext>({ values, io: { cwd: dir } });

const refusal = (values: Record<string, unknown>): string => {
  try {
    renamesOf(contextOf(values));
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

describe("renamesOf", () => {
  it("none given is no map", () => {
    expect(renamesOf(contextOf({}))).toBeUndefined();
  });

  it("--rename is repeatable and never split at a comma; the file adds its pairs", () => {
    const file = join(dir, "map.json");
    writeFileSync(file, JSON.stringify({ c: "d" }));
    const map = renamesOf(contextOf({ rename: ["a=b,x"], "rename-map": file }));
    expect([...(map ?? [])]).toEqual([
      ["a", "b,x"],
      ["c", "d"],
    ]);
  });

  it.each([
    [{ rename: ["a"] }, "expected <old>=<new>"],
    [{ rename: ["=b"] }, "neither empty"],
    [{ rename: ["a="] }, "neither empty"],
    [{ rename: ["a=a"] }, "to itself"],
    [{ rename: ["a=b", "a=c"] }, "renamed twice"],
    [{ rename: ["a=c", "b=c"] }, "renamed to c"],
    [{ rename: ["a=b", "b=c"] }, "moves once"],
  ])("refuses %j", (values, why) => {
    expect(refusal(values)).toContain(why);
  });

  it("refuses a map file that is no readable object of texts", () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "[1]");
    expect(refusal({ "rename-map": bad })).toContain("object of old names");
    writeFileSync(bad, '{"a": 1}');
    expect(refusal({ "rename-map": bad })).toContain("object of old names");
    expect(refusal({ "rename-map": join(dir, "missing.json") })).toContain("not a readable JSON");
  });
});
