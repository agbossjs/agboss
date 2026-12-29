/** #1609 — `agboss rename` never drops a script of package.json, nor reformats the file. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { renameInScripts } from "../../src/refactor/rename-scripts.js";
import { VirtualWorkspace } from "../../src/refactor/virtual-workspace.js";
import { freshRoot, removeRoots } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const workspaceOf = (scripts: Record<string, string>, indent: string) => {
  const root = freshRoot("rename-scripts");
  const text = `${JSON.stringify({ name: "x", scripts }, null, indent)}\n`;
  writeFileSync(join(root, "package.json"), text);
  return { root, workspace: new VirtualWorkspace(root) };
};

const rename = (workspace: VirtualWorkspace) =>
  renameInScripts(workspace, new Map(), "refund-tool", "money-tool", true);

describe("rename in package.json scripts", () => {
  it("#1609: refuses to rename a script onto one that exists", () => {
    const { root, workspace } = workspaceOf(
      { "eval:refund-tool": "a", "eval:money-tool": "b" },
      "  ",
    );
    const before = readFileSync(join(root, "package.json"), "utf8");

    expect(() => rename(workspace)).toThrow(/eval:money-tool/u);
    expect(workspace.read("package.json")).toBe(before);
  });

  it("#1609: keeps the file's indentation", () => {
    const { workspace } = workspaceOf({ "eval:refund-tool": "a" }, "\t");

    rename(workspace);

    expect(workspace.read("package.json")).toBe(
      '{\n\t"name": "x",\n\t"scripts": {\n\t\t"eval:money-tool": "a"\n\t}\n}\n',
    );
  });
});
