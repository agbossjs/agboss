import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIFECYCLE_HOOKS } from "../../src/components/container/lifecycle-hooks.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const RULE = "agboss/no-component-state";

/** The rule's findings for `code` as a framework source file, linted with the repo's own config. */
async function findings(code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: root });
  const [result] = await eslint.lintText(code, {
    filePath: `${root}packages/agboss/src/components/container/container.ts`,
  });
  return (result?.messages ?? [])
    .filter((message) => message.ruleId === RULE)
    .map((message) => message.message);
}

const tool = (body: string, constructorBody = ""): string => `
import { Tool } from "../decorators.js";
class Query {}
@Tool({ name: "jobs-tool", description: "d", input: Query, output: Query })
export class Jobs {
  private seen: string[] = [];
  private calls = 0;
  constructor() {
${constructorBody}
  }
  async execute(input: Query): Promise<Query> {
${body}
    return Promise.resolve(input);
  }
}
`;

const service = (member: string): string => `
import { Injectable } from "../decorators.js";
@Injectable()
export class JobCacheService {
  private cache: string[] = [];
${member}
}
`;

describe("#261 AC2: `this.x = …` outside the constructor of a component is a lint error", () => {
  it("flags `this.x = …` and `this.x++` in a method of a @Tool", async () => {
    const found = await findings(tool("    this.seen = [];\n    this.calls++;"));

    expect(found).toHaveLength(2);
    expect(found[0]).toContain("`this.seen = …` outside the constructor of a @Tool");
    expect(found[1]).toContain("`this.calls = …`");
  }, 180_000);

  it("flags any component, any method but a lifecycle hook: an arrow-function member, a callback inside a method; an onInit is allowed (#1324)", async () => {
    const onInit = await findings(service("  onInit(): void {\n    this.cache = ['a'];\n  }"));
    const arrow = await findings(service("  warm = (): void => {\n    this.cache = [];\n  };"));
    const callback = await findings(
      service("  warm(): void {\n    [1].forEach(() => {\n      this.cache = [];\n    });\n  }"),
    );

    expect([onInit, arrow, callback].map((found) => found.length)).toEqual([0, 1, 1]);
    expect(arrow[0]).toContain("outside the constructor of a @Injectable");
  }, 180_000);

  it.each(LIFECYCLE_HOOKS)(
    "allows it in %s: every hook the container calls is wired once, not state (#1324)",
    async (hook) => {
      const found = await findings(service(`  ${hook}(): void {\n    this.cache = ['a'];\n  }`));

      expect(found).toEqual([]);
    },
    180_000,
  );

  it("flags a method that only looks like a hook (`onStarted`, `onStopped`)", async () => {
    const started = await findings(service("  onStarted(): void {\n    this.cache = [];\n  }"));
    const stopped = await findings(service("  onStopped(): void {\n    this.cache = [];\n  }"));

    expect([started.length, stopped.length]).toEqual([1, 1]);
  }, 180_000);

  it("allows it in the constructor, in locals, in a function with its own `this` and outside components", async () => {
    const inConstructor = await findings(tool("", "    this.calls = 1;"));
    const local = await findings(tool("    const seen: string[] = [];\n    seen.push('a');"));
    const ownThis = await findings(
      tool("    const reset = function (this: { n: number }) { this.n = 0; };\n    void reset;"),
    );
    const plain = await findings(
      "export class Counter {\n  n = 0;\n  add(): void {\n    this.n += 1;\n  }\n}\n",
    );

    expect([inConstructor, local, ownThis, plain]).toEqual([[], [], [], []]);
  }, 180_000);
});

describe("#1460 AC3: a class with @AllowInProcessState is not reported (Decision 90)", () => {
  const marked = (decorator: string): string => `
import { Injectable, AllowInProcessState } from "../decorators.js";
${decorator}
@Injectable()
export class RateMemoService {
  private memo: string[] = [];
  warm(): void {
    this.memo = [];
  }
}
`;

  it("one that says why, in either order of its decorators, needs no eslint-disable", async () => {
    expect(await findings(marked('@AllowInProcessState({ reason: "a memo of rates" })'))).toEqual(
      [],
    );
    expect(
      await findings(`
import { Injectable, AllowInProcessState } from "../decorators.js";
@AllowInProcessState({ reason: "a memo of rates" })
@Injectable()
export class RateMemoService {
  private memo: string[] = [];
  warm(): void {
    this.memo = [];
  }
}
`),
    ).toEqual([]);
  }, 180_000);

  it("a component without it is still reported, and another decorator's allowance does not count", async () => {
    expect(await findings(marked(""))).toHaveLength(1);
    expect(
      await findings(`
import { Injectable, AllowAmbientEffects } from "../decorators.js";
@AllowAmbientEffects({ reason: "a probe" })
@Injectable()
export class RateMemoService {
  private memo: string[] = [];
  warm(): void {
    this.memo = [];
  }
}
`),
    ).toHaveLength(1);
  }, 180_000);
});
