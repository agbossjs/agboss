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

const workspaceWith = (text: string) => {
  const root = freshRoot("rename-scripts");
  writeFileSync(join(root, "package.json"), text);
  return { root, workspace: new VirtualWorkspace(root) };
};

const workspaceOf = (scripts: Record<string, string>, indent: string) =>
  workspaceWith(`${JSON.stringify({ name: "x", scripts }, null, indent)}\n`);

const rename = (workspace: VirtualWorkspace) =>
  renameInScripts(workspace, new Map(), "refund-tool", "money-tool", true);

describe("rename in package.json scripts", () => {
  it("#1609: refuses to rename a script onto one that exists", () => {
    const { root, workspace } = workspaceOf(
      { "eval:refund-tool": "a", "eval:money-tool": "b" },
      "  ",
    );
    const before = readFileSync(join(root, "package.json"), "utf8");

    expect(() => rename(workspace)).toThrow(
      expect.objectContaining({
        kind: "conflict",
        code: "scaffold.conflict",
        message: expect.stringContaining("eval:money-tool") as string,
      }) as Error,
    );
    expect(workspace.read("package.json")).toBe(before);
  });

  it("#1609: keeps the file's indentation", () => {
    const { workspace } = workspaceOf({ "eval:refund-tool": "a" }, "\t");

    rename(workspace);

    expect(workspace.read("package.json")).toBe(
      '{\n\t"name": "x",\n\t"scripts": {\n\t\t"eval:money-tool": "a"\n\t}\n}\n',
    );
  });

  it("#1609: keeps a wider indentation, and gives a file of one line the usual two spaces", () => {
    const wide = workspaceOf({ "eval:refund-tool": "a" }, "    ").workspace;
    const flat = workspaceWith('{"name": "x", "scripts": {"eval:refund-tool": "a"}}').workspace;

    expect(rename(wide)).toEqual(["package.json"]);
    expect(rename(flat)).toEqual(["package.json"]);

    const renamed = { name: "x", scripts: { "eval:money-tool": "a" } };
    expect(wide.read("package.json")).toBe(`${JSON.stringify(renamed, null, 4)}\n`);
    expect(flat.read("package.json")).toBe(`${JSON.stringify(renamed, null, 2)}\n`);
  });

  it("#1609: names no file when there is none, or none of its scripts has the name", () => {
    const other = workspaceOf({ "eval:other-refund-tool": "a" }, "\t");
    const before = other.workspace.read("package.json");

    expect(rename(new VirtualWorkspace(freshRoot("rename-scripts")))).toEqual([]);
    expect(rename(other.workspace)).toEqual([]);
    expect(other.workspace.read("package.json")).toBe(before);
  });

  it("#1609: only looks when it is not to write", () => {
    const { workspace } = workspaceOf({ "eval:refund-tool": "a" }, "  ");
    const before = workspace.read("package.json");

    expect(renameInScripts(workspace, new Map(), "refund-tool", "money-tool", false)).toEqual([
      "package.json",
    ]);
    expect(workspace.read("package.json")).toBe(before);
  });

  it("#1609: renames the name wherever a command has it, and reads its signs as themselves", () => {
    const { workspace } = workspaceOf({ go: "run a.b a.b, not axb" }, "  ");

    renameInScripts(workspace, new Map(), "a.b", "c", true);

    expect(workspace.read("package.json")).toContain('"go": "run c c, not axb"');
  });
});
