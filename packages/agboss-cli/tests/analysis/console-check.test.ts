/**
 * #1610 AC4: what the source check finds — a raw `console` in a component's closure — and the warnings
 * `agboss check` makes of it (`[log.raw-console]`). Unit tests of `console-check.ts`, the shard `raw-console`'s.
 */
import { describe, expect, it } from "vitest";
import { componentsOf } from "../../src/analysis/components.js";
import { rawConsoleFindingsOf } from "../../src/analysis/console-check.js";
import { rawConsoleWarnings } from "../../src/cli/check-raw-console.js";
import type { ComponentSource } from "../../src/cli/component-source.js";
import { projectOf } from "./project.js";

/** What the check says for a project's files: `ClassName: chains`. */
function foundIn(files: Readonly<Record<string, string>>): string[] {
  const project = projectOf(files);
  return componentsOf(project).flatMap((component) =>
    rawConsoleFindingsOf(project, component).map(
      (found) => `${found.component.className}: ${found.chains.join(",")}`,
    ),
  );
}

const HEAD =
  'import { Injectable, Tool, Action, Logger, AllowAmbientEffects, Application, Workflow } from "@agboss/core";\n';

describe("AC4: what the source check finds", () => {
  it("AC4: every console method, in the class and through a helper", () => {
    expect(
      foundIn({
        "src/a.tool.ts": `${HEAD}@Tool({ name: "a-tool" } as never)\nexport class A { go() { console.log(1); console.error(2); } }\n`,
        "src/b.tool.ts": `${HEAD}import { help } from "./help.js";\n@Tool({ name: "b-tool" } as never)\nexport class B { go() { return help(); } }\n`,
        "src/help.ts": "export const help = () => console.info(3);\n",
      }),
    ).toEqual(["A: console.error,console.log", "B: console.info"]);
  });

  it("AC4: a shadowed console, a parameter named console and an import of one are the project's own", () => {
    expect(
      foundIn({
        "src/a.service.ts": `${HEAD}@Injectable()\nexport class A { go() { const console = { log: (x: number) => x }; return console.log(1); } }\n`,
        "src/b.service.ts": `${HEAD}@Injectable()\nexport class B { go(console: { warn(x: number): void }) { console.warn(1); } }\n`,
        "src/c.service.ts": `${HEAD}import { console } from "./own.js";\n@Injectable()\nexport class C { go() { console.log(1); } }\n`,
        "src/own.ts": "export const console = { log: (x: number) => x };\n",
      }),
    ).toEqual([]);
  });

  it("AC4: a class that extends Logger, and one marked @AllowAmbientEffects, are exempt", () => {
    expect(
      foundIn({
        "src/a.service.ts": `${HEAD}@Injectable()\nexport class A extends Logger { write() { console.log(1); } }\n@AllowAmbientEffects({ reason: "banner" })\n@Injectable()\nexport class B { go() { console.log(2); } }\n`,
      }),
    ).toEqual([]);
  });

  it.each(["Logger", "ConsoleLogger", "JsonLogger", "SilentLogger"])(
    "AC4: a class that extends %s writes the line itself and has no finding",
    (base) => {
      expect(
        foundIn({
          "src/a.service.ts": `import { Injectable, ${base} } from "@agboss/core";\n@Injectable()\nexport class A extends ${base} { write() { console.log(1); } }\n`,
        }),
      ).toEqual([]);
    },
  );

  it("AC4: a class that extends some other base is not exempt", () => {
    expect(
      foundIn({
        "src/a.service.ts": `import { Injectable, Tool } from "@agboss/core";\nclass Other { }\n@Injectable()\nexport class A extends Other { write() { console.log(1); } }\n`,
      }),
    ).toEqual(["A: console.log"]);
  });

  it("AC4: only the console is reported of the ambient names a class uses", () => {
    expect(
      foundIn({
        "src/a.service.ts": `${HEAD}@Injectable()\nexport class A { go() { return [process.cwd(), Date.now()]; } }\n`,
        "src/b.service.ts": `${HEAD}@Injectable()\nexport class B { go() { process.cwd(); console.warn(Date.now()); } }\n`,
      }),
    ).toEqual(["B: console.warn"]);
  });

  it("AC4: an application and a workflow only list components: what theirs write is told once, under theirs", () => {
    const files = {
      "src/a.tool.ts": `${HEAD}@Tool({ name: "a-tool" } as never)\nexport class A { go() { console.log(1); } }\n`,
      "src/w.workflow.ts": `${HEAD}import { A } from "./a.tool.js";\n@Workflow({ tools: [A] } as never)\nexport class W { go() { console.log(2); return A; } }\n`,
      "src/app.ts": `${HEAD}import { W } from "./w.workflow.js";\n@Application({ workflows: [W] } as never)\nexport class App { go() { console.log(3); return W; } }\n`,
    };

    expect(foundIn(files)).toEqual(["A: console.log"]);
  });

  it("AC4: a message is reported once per class, with the first use's line", () => {
    const project = projectOf({
      "src/a.service.ts": `${HEAD}@Injectable()\nexport class A {\n  go() {\n    console.log(1);\n    console.warn(2);\n  }\n}\n`,
    });
    const [component] = componentsOf(project);
    if (component === undefined) throw new Error("the project has no component");
    const found = rawConsoleFindingsOf(project, component);

    expect(found).toHaveLength(1);
    expect(found[0]?.line).toBe(5);
  });
});

describe("AC4: the warnings of agboss check", () => {
  const files = {
    "src/a.service.ts": `${HEAD}@Injectable()\nexport class A {\n  go() {\n    console.log(1);\n  }\n}\n`,
    "src/b.service.ts": `${HEAD}@Injectable()\nexport class B {\n  go() {\n    console.log(2);\n    console.error(3);\n  }\n}\n`,
  };

  /** The component source of a project, reaching only `reached`. */
  function sourceOf(reached: readonly string[]): ComponentSource {
    const project = projectOf(files);
    return {
      project,
      reached: new Set(reached),
      components: componentsOf(project),
      shown: (file) => `shown/${file}`,
    };
  }

  it("AC4: one warning per reaching class: its code, the file as shown, the first use's line and its message", () => {
    const warnings = rawConsoleWarnings(sourceOf(["src/a.service.ts"]));

    expect(warnings).toEqual([
      {
        file: "shown/src/a.service.ts",
        line: 5,
        code: "log.raw-console",
        message:
          "A writes to raw console (console.log) bypassing @PiiPolicy masking and trace correlation \u2014 inject StepLogger (deps: [StepLogger]) instead, or mark the class @AllowAmbientEffects({ reason })",
      },
    ]);
  });

  it("AC4: the chains of a message are told apart by a comma", () => {
    const warnings = rawConsoleWarnings(sourceOf(["src/b.service.ts"]));

    expect(warnings[0]?.message).toContain("raw console (console.error, console.log) bypassing");
  });

  it("AC4: a component the application does not reach is not warned about, and no source is none", () => {
    expect(rawConsoleWarnings(sourceOf([]))).toEqual([]);
    expect(rawConsoleWarnings(undefined)).toEqual([]);
    expect(rawConsoleWarnings(sourceOf(["src/a.service.ts", "src/b.service.ts"]))).toHaveLength(2);
  });
});
