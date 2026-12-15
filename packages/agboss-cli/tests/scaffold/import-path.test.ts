import { relative } from "node:path/posix";
import { describe, expect, it } from "vitest";
import { importPath } from "../../src/scaffold/workflow-graph.js";

/**
 * #1653: an import specifier is read from the two paths alone, both from the project's root — never from the folder the process
 * runs in, which is another one than the root when a command runs in-process for a project of its own.
 */

/** A path from the root that climbs out of it to the process's own folder's parent, then down into the process's folder again. */
const throughTheProcessFolder = (): string => {
  const [last = ""] = process.cwd().split("/").slice(-1);
  return `../${last}/lib/tool.ts`;
};

describe("#1653: importPath", () => {
  it("names a module in the same folder, a deeper one and one beside it", () => {
    expect(importPath("src/a.ts", "src/b.ts")).toBe("./b.js");
    expect(importPath("a.ts", "b.ts")).toBe("./b.js");
    expect(importPath("src/a.ts", "src/tools/b.tool.ts")).toBe("./tools/b.tool.js");
    expect(importPath("src/eval-suites/a.eval-suite.ts", "src/tools/b.tool.ts")).toBe(
      "../tools/b.tool.js",
    );
    expect(importPath("./src/x/a.ts", "src/y/../b.ts")).toBe("../b.js");
  });

  it("climbs out of the root as the path does, whatever folder the process runs in", () => {
    const target = throughTheProcessFolder();

    // relative() reads the climb against the process's folder and shortens it into that folder's own name
    expect(relative("src/eval-suites", target)).not.toBe(`../../${target}`);
    expect(importPath("src/eval-suites/a.eval-suite.ts", target)).toBe(
      `../../${target.replace(/\.ts$/, ".js")}`,
    );
    expect(importPath("a.ts", "../b.ts")).toBe("../b.js");
  });

  it("takes an absolute path, and a source above the root, from the process's folder as before", () => {
    expect(importPath("/p/src/a.ts", "/p/lib/b.ts")).toBe("../lib/b.js");
    expect(importPath("src/a.ts", "/p/lib/b.ts")).toBe(relative("src", "/p/lib/b.js"));
    expect(importPath("/p/src/a.ts", "lib/b.ts")).toBe(relative("/p/src", "lib/b.js"));
    expect(importPath("../up/a.ts", "src/b.ts")).toBe(relative("../up", "src/b.js"));
  });
});
