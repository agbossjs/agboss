import { LIFECYCLE_HOOKS } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { componentsOf } from "../../src/analysis/components.js";
import { allowsInProcessState, stateOf } from "../../src/analysis/state.js";
import type { SourceProject } from "../../src/analysis/source-project.js";
import { projectOf } from "./project.js";

const HEAD = 'import { Tool, Injectable } from "@agboss/core";\n';

/** `kind name @file:line [writer]` for each piece of state the component `name` keeps. */
function stateIn(project: SourceProject, name: string): string[] {
  const components = componentsOf(project);
  const component = components.find((one) => one.className === name);
  if (component === undefined) throw new Error(`no component ${name}`);
  const others = new Set(components.map((one) => one.declaration));
  return stateOf(project, component, (statement) => others.has(statement as never)).map(
    (one) =>
      `${one.kind} ${one.name} @${one.file}:${String(one.line)}${one.writer === undefined ? "" : ` by ${one.writer}`}`,
  );
}

const toolWith = (body: string, before = ""): SourceProject =>
  projectOf({ "src/a.ts": `${HEAD}${before}\n@Tool()\nexport class T {\n${body}\n}\n` });

describe("#1460: a component keeps no state in an instance field", () => {
  it("a Set field filled by one call and read by the next is state (AC1)", () => {
    const project = toolWith(
      "  private readonly seen = new Set<string>();\n  run(id: string) { if (this.seen.has(id)) return; this.seen.add(id); }",
    );

    expect(stateIn(project, "T")).toEqual(["instance-field seen @src/a.ts:6"]);
  });

  it("an assignment, a compound assignment, ++, a delete, a destructuring and a write through the field are all state", () => {
    const project = toolWith(
      [
        "  a = 0; b = 0; c = 0; d = { x: 1 }; e = { y: 1 }; f: number[] = []; g = 0;",
        "  run() {",
        "    this.a = 1;",
        "    this.b += 1;",
        "    this.c++;",
        "    delete this.d.x;",
        "    this.e.y = 2;",
        "    this.f[0] = 3;",
        "    [this.g] = [1];",
        "  }",
      ].join("\n"),
    );

    expect(stateIn(project, "T").map((one) => one.split(" ")[1])).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
      "g",
    ]);
  });

  it("a Map, an array and their in-place methods are state; reading them is not", () => {
    const project = toolWith(
      "  m = new Map<string, number>(); l: number[] = [];\n  run() { this.m.set('a', 1); this.l.push(1); this.l.sort(); return [this.m.get('a'), this.l.length, this.m.size]; }",
    );

    expect(stateIn(project, "T").map((one) => one.split(" ")[1])).toEqual(["m", "l"]);
  });

  it("an injected dependency and a constant are fine, and so is a call that merely has a mutator's name", () => {
    const project = projectOf({
      "src/a.ts": `${HEAD}export class Repo { set(a: string) { return a; } add(a: string) { return a; } }
@Injectable()
export class Svc { save() {} }
@Tool()
export class T {
  readonly limit = 3;
  constructor(private readonly repo: Repo, private readonly svc: Svc) {}
  run() { this.repo.set('a'); this.repo.add('b'); this.svc.save(); return this.limit; }
}`,
    });

    expect(stateIn(project, "T")).toEqual([]);
  });

  it("the constructor and the lifecycle hooks may set a field; a method of the same name as a hook, static, does not count as one", () => {
    const project = toolWith(
      [
        "  x = 0; y = 0;",
        "  constructor() { this.x = 1; }",
        "  onInit() { this.y = 2; }",
        "  onReady() { this.y = 3; }",
        "  onBeforeDestroy() { this.y = 4; }",
        "  onDestroy() { this.y = 5; }",
        "  run() { return this.x + this.y; }",
      ].join("\n"),
    );

    expect(stateIn(project, "T")).toEqual([]);
  });

  it.each(LIFECYCLE_HOOKS)(
    "%s, a lifecycle hook the container calls, may set a field; a static one of that name may not",
    (hook) => {
      const project = toolWith(
        `  y = 0;\n  ${hook}() { this.y = 1; }\n  static ${hook}() { Object.assign(this, {}); }`,
      );

      expect(stateIn(project, "T")).toEqual([]);
    },
  );

  it("a method that only looks like a hook (onStarted, onStopped) is state", () => {
    const project = toolWith(
      "  a = 0; b = 0;\n  onStarted() { this.a = 1; }\n  onStopped() { this.b = 1; }",
    );

    expect(stateIn(project, "T").map((one) => one.split(" ")[1])).toEqual(["a", "b"]);
  });

  it("an arrow function inside a method writes the instance; a plain function has a this of its own", () => {
    const project = toolWith(
      "  a = 0; b = 0;\n  run() { [1].forEach(() => { this.a++; }); [1].forEach(function () { this.b++; }); }",
    );

    expect(stateIn(project, "T").map((one) => one.split(" ")[1])).toEqual(["a"]);
  });

  it("an arrow-function field and an accessor run after construction", () => {
    const project = toolWith(
      "  a = 0; b = 0;\n  go = () => { this.a++; };\n  set v(x: number) { this.b = x; }",
    );

    expect(stateIn(project, "T").map((one) => one.split(" ")[1])).toEqual(["a", "b"]);
  });

  it("a field written twice is one finding, at the first write", () => {
    const project = toolWith("  a = 0;\n  run() { this.a = 1; }\n  other() { this.a = 2; }");

    expect(stateIn(project, "T")).toEqual(["instance-field a @src/a.ts:6"]);
  });
});

describe("#1460: a component keeps no state in a static field", () => {
  it("a static counter is state, declared or written; a readonly constant is not", () => {
    const project = toolWith(
      "  static count = 0;\n  static readonly LIMIT = 3;\n  static readonly seen = new Set<string>();\n  static note() { this.seen.add('x'); }\n  run() { return T.LIMIT; }",
    );

    expect(stateIn(project, "T")).toEqual([
      "static-field T.count @src/a.ts:5",
      "static-field T.seen @src/a.ts:8",
    ]);
  });

  it("a static written through the class name by code the component reaches is state", () => {
    const project = projectOf({
      "src/a.ts": `${HEAD}import { Counter } from "./counter.js";\n@Tool()\nexport class T { run() { Counter.hits++; } }`,
      "src/counter.ts": "export class Counter { static hits = 0; }",
    });

    expect(stateIn(project, "T")).toEqual(["static-field Counter.hits @src/a.ts:4 by run"]);
  });
});

describe("#1460: a component keeps no state in a module-level binding", () => {
  it("a module-level Map in the component's own file is state (AC2)", () => {
    const project = toolWith(
      "  run(id: string) { cache.set(id, 1); }",
      "const cache = new Map<string, number>();",
    );

    expect(stateIn(project, "T")).toEqual(["module-binding cache @src/a.ts:5 by run"]);
  });

  it("a module-level let, written by the component, is state", () => {
    const project = toolWith("  run() { counter += 1; }", "let counter = 0;");

    expect(stateIn(project, "T")).toEqual(["module-binding counter @src/a.ts:5 by run"]);
  });

  it("a module-level Map changed by an imported in-project helper is state, found where the helper writes it (AC2)", () => {
    const project = projectOf({
      "src/a.ts": `${HEAD}import { remember } from "./helper.js";\n@Tool()\nexport class T { run(id: string) { remember(id); } }`,
      "src/helper.ts":
        "const cache = new Map<string, boolean>();\nexport function remember(id: string) { cache.set(id, true); }",
    });

    expect(stateIn(project, "T")).toEqual(["module-binding cache @src/helper.ts:2 by remember"]);
  });

  it("a binding changed through a helper of a helper, through an arrow function constant, is found too", () => {
    const project = projectOf({
      "src/a.ts": `${HEAD}import { outer } from "./h1.js";\n@Tool()\nexport class T { run() { outer(); } }`,
      "src/h1.ts": 'import { inner } from "./h2.js";\nexport const outer = () => inner();',
      "src/h2.ts": "let n = 0;\nexport const inner = () => { n++; };",
    });

    expect(stateIn(project, "T")).toEqual(["module-binding n @src/h2.ts:2 by inner"]);
  });

  it("a constant read, a local variable and a parameter are not state", () => {
    const project = toolWith(
      "  run(list: number[]) { const local = new Map<string, number>(); local.set('a', 1); list.push(LIMIT); return local.size; }",
      "const LIMIT = 3;",
    );

    expect(stateIn(project, "T")).toEqual([]);
  });

  it("another component's own state is its own finding, not the caller's", () => {
    const project = projectOf({
      "src/a.ts": `${HEAD}const memo = new Map<string, number>();
@Injectable()
export class Svc { remember(id: string) { memo.set(id, 1); } }
@Tool()
export class T { constructor(private readonly svc: Svc) {} run() { this.svc.remember('a'); } }`,
    });

    expect(stateIn(project, "T")).toEqual([]);
    expect(stateIn(project, "Svc")).toEqual(["module-binding memo @src/a.ts:4 by remember"]);
  });

  it("a component that keeps no state has no findings", () => {
    expect(stateIn(toolWith("  run(x: number) { return x + 1; }"), "T")).toEqual([]);
  });
});

describe("#1460 AC3: only the framework's @AllowInProcessState marks a component", () => {
  const allowedBy = (head: string, decorator: string): boolean => {
    const project = projectOf({
      "src/a.ts": `${head}\n${decorator}\n@Injectable()\nexport class S { n = 0; bump() { return ++this.n; } }`,
    });
    const [component] = componentsOf(project);
    if (component === undefined) throw new Error("no component");
    return allowsInProcessState(component);
  };

  it("the framework's decorator counts, under an alias too; another allowance, or a project's own decorator of that name, does not", () => {
    const reason = '({ reason: "a memo" })';
    expect(
      allowedBy(
        'import { Injectable, AllowInProcessState } from "@agboss/core";',
        `@AllowInProcessState${reason}`,
      ),
    ).toBe(true);
    expect(
      allowedBy(
        'import { Injectable, AllowInProcessState as Keep } from "@agboss/core";',
        `@Keep${reason}`,
      ),
    ).toBe(true);
    expect(
      allowedBy(
        'import { Injectable, AllowAmbientEffects } from "@agboss/core";',
        `@AllowAmbientEffects${reason}`,
      ),
    ).toBe(false);
    expect(
      allowedBy(
        'import { Injectable } from "@agboss/core";\nconst AllowInProcessState = (_: unknown) => (c: unknown) => c;',
        `@AllowInProcessState${reason}`,
      ),
    ).toBe(false);
  });
});
