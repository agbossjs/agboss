import { describe, expect, it } from "vitest";
import { componentsOf } from "../../src/analysis/components.js";
import { projectOf } from "./project.js";

const project = projectOf({
  "src/refund.tool.ts": [
    'import { Tool, Injectable as Service } from "@agboss/core";',
    'import { Rag } from "@agboss/core/rag";',
    'import * as agboss from "@agboss/core";',
    "@Tool({ name: 'refund' })",
    "export class RefundTool {}",
    "@Service()",
    "export class Mailer {}",
    "@Rag({ name: 'kb' })",
    "class Kb {}",
    "@agboss.Router({ name: 'r' })",
    "export class Route {}",
    "export class Plain {}",
    "@agboss.NotAComponent()",
    "export class Odd {}",
  ].join("\n"),
  "src/own.ts": [
    'import { Tool } from "./own-decorators.js";',
    "@Tool()",
    "export class Mine {}",
    "@Frozen",
    "export class Other {}",
  ].join("\n"),
  "src/own-decorators.ts": "export const Tool = () => () => {};",
  "src/anonymous.ts": 'import { Tool } from "@agboss/core";\n@Tool()\nexport default class {}\n',
});

describe("#997: components are the classes decorated from the framework, told by the import", () => {
  const found = componentsOf(project);

  it("finds every decorated class with its decorator, by file then position", () => {
    expect(found.map((one) => `${one.file} ${one.className} @${one.decorator}`)).toEqual([
      "src/anonymous.ts default @Tool",
      "src/refund.tool.ts RefundTool @Tool",
      "src/refund.tool.ts Mailer @Injectable",
      "src/refund.tool.ts Kb @Rag",
      "src/refund.tool.ts Route @Router",
    ]);
  });

  it("an aliased import and a namespace import count; a project's own decorator of the same name does not", () => {
    expect(found.some((one) => one.className === "Mailer")).toBe(true);
    expect(found.some((one) => one.className === "Route")).toBe(true);
    expect(found.some((one) => one.file === "src/own.ts")).toBe(false);
  });

  it("carries the declaration and the decorator as written", () => {
    const tool = found.find((one) => one.className === "RefundTool");

    expect(tool?.declaration.name?.text).toBe("RefundTool");
    expect(tool?.decoratorNode.getText()).toBe("@Tool({ name: 'refund' })");
  });
});
