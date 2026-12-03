import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { componentsOf } from "../../src/analysis/components.js";
import { closureOfStatement } from "../../src/analysis/closure.js";
import { reachableFiles } from "../../src/analysis/module-graph.js";
import { openSourceProject } from "../../src/analysis/source-project.js";

const root = join(import.meta.dirname, "../../../../examples/flow-patterns");

describe("#997: the analysis reads the repository's own reference project", () => {
  it("finds its components, and every one has a complete closure inside the project", () => {
    const project = openSourceProject({ root });
    const components = componentsOf(project);

    expect(components.length).toBeGreaterThan(50);
    expect(new Set(components.map((one) => one.decorator))).toContain("Tool");
    for (const component of components) {
      const closure = closureOfStatement(project, component.declaration);
      expect(closure.root.name).toBe(component.className);
      expect(closure.files).toContain(component.file);
      expect(closure.files.every((file) => project.files.includes(file))).toBe(true);
    }
  }, 120_000);

  it("the application file reaches the files of its workflows", () => {
    const project = openSourceProject({ root });

    expect(reachableFiles(project, "src/flow-patterns.application.ts").length).toBeGreaterThan(20);
  }, 120_000);
});
