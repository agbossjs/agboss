/**
 * #1356 (shard `assembly-options`): `[decorator.unknown-option]` at its edges — the edit distance behind "did you
 * mean", the way a key and a name are shown, the factory values among a decorator's options, and the bounds of the walk.
 */
import { describe, expect, it } from "vitest";
import { analyseWorkflow } from "../../src/flow/analyse/analyse.js";
import { closestKey, unknownOptionViolations } from "../../src/application/unknown-option-rules.js";
import type { Class } from "../../src/components/injection.js";
import { optionKeys, recordOptionKeys } from "../../src/components/option-keys.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import {
  Action,
  Agent,
  Arbiter,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  listOf,
  type Tracked,
} from "../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { onStart, toAgent } from "../helpers/flow.js";
import { LocalModelProvider } from "../models/providers.fixture.js";
import { seconds, days } from "../../src/units/index.js";

type Loose = Record<string, unknown>;

/** Options as a JS caller or a spread of an untyped variable gives them: the compiler sees nothing. */
const loose = (options: Loose): never => options as never;

const ALLOW = optionKeys<{
  name?: 1;
  driver?: 1;
  bag?: 1;
  items?: 1;
  first?: 1;
  second?: 1;
  cyclic?: 1;
  list?: 1;
  object?: 1;
  bare?: 1;
  instance?: 1;
  map?: 1;
  cls?: 1;
  nothing?: 1;
  text?: 1;
  n?: 1;
}>()([
  "name",
  "driver",
  "bag",
  "items",
  "first",
  "second",
  "cyclic",
  "list",
  "object",
  "bare",
  "instance",
  "map",
  "cls",
  "nothing",
  "text",
  "n",
]);
const NONE = optionKeys<{ ok?: 1 }>()(["ok"]);

/** A class that recorded `options` as `decorator` did. */
function recorded(decorator: string, options: unknown, allow = NONE) {
  class Recorded {
    readonly kind = "recorded";
  }
  recordOptionKeys(Recorded, decorator, options, allow);
  return Recorded;
}

const messagesOf = (...classes: Class[]): string[] =>
  unknownOptionViolations(classes).map((found) => found.message);

describe("closestKey: the edit distance", () => {
  /** Optimal string alignment: an insert, a delete, a change or a swap of two neighbours is one edit. */
  function reference(a: string, b: string): number {
    const rows: number[][] = [];
    const at = (i: number, j: number): number => rows[i]?.[j] ?? 0;
    for (let i = 0; i <= a.length; i++) {
      rows.push([]);
      for (let j = 0; j <= b.length; j++) {
        const edges = [
          at(i - 1, j) + 1,
          at(i, j - 1) + 1,
          at(i - 1, j - 1) + Number(a[i - 1] !== b[j - 1]),
        ];
        const swap = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
        if (swap) edges.push(at(i - 2, j - 2) + 1);
        rows[i]?.push(i === 0 || j === 0 ? i + j : Math.min(...edges));
      }
    }
    return at(a.length, b.length);
  }

  const words = (alphabet: string, longest: number): string[] => {
    const found = [""];
    for (const word of found)
      if (word.length < longest) for (const letter of alphabet) found.push(word + letter);
    return found;
  };

  it("accepts exactly the names within the limit: a swap of neighbours counts once", () => {
    const all = words("abc", 5);
    for (const most of [1, 2, 3]) {
      for (const key of all) {
        const limit = Math.min(most, Math.max(1, Math.floor(key.length / 3)));
        for (const name of all) {
          const found = closestKey(key, [name], most);
          expect(found, `${key} -> ${name} (most ${String(most)})`).toBe(
            reference(key, name) <= limit ? name : undefined,
          );
        }
      }
    }
  });

  it("reads longer keys against the limit of a third of their length", () => {
    const longer = words("ab", 9).filter((word) => word.length >= 6);
    for (const key of longer.filter((_, index) => index % 7 === 0)) {
      const limit = Math.min(3, Math.floor(key.length / 3));
      for (const name of longer.filter((_, index) => index % 11 === 3)) {
        expect(closestKey(key, [name]), `${key} -> ${name}`).toBe(
          reference(key, name) <= limit ? name : undefined,
        );
      }
    }
  });

  it("names a swap of two neighbours: modle is model", () => {
    expect(closestKey("modle", ["model"], 1)).toBe("model");
    expect(closestKey("mdoel", ["name", "model"], 1)).toBe("model");
  });

  it("takes the nearest name whatever its place in the list, and the first of equals", () => {
    const key = "abcdef";
    expect(closestKey(key, ["abcxyf", "abcdeg", "abxxxf"])).toBe("abcdeg");
    expect(closestKey(key, ["abcdeg", "abcxyf", "abxxxf"])).toBe("abcdeg");
    expect(closestKey(key, ["abcxyf", "abxxxf", "abcdeg"])).toBe("abcdeg");
    expect(closestKey(key, ["abcdex", "abcdey"])).toBe("abcdex");
    expect(closestKey(key, ["abcdey", "abcdex"])).toBe("abcdey");
  });

  it("is blind to case, and finds nothing when no name is near", () => {
    expect(closestKey("PIIPOLICIES", ["guardrails", "piiPolicies"])).toBe("piiPolicies");
    expect(closestKey("zzzzzz", ["guardrails", "piiPolicies"])).toBeUndefined();
    expect(closestKey("key", [])).toBeUndefined();
  });
});

describe("how a key and a name are shown", () => {
  const STRAY = optionKeys<{ ok?: 1 }>()(["ok"]);

  it("keeps letters, digits and _ $ . - of any script, and puts ? for the rest", () => {
    const found = messagesOf(
      recorded("D", { "a b\n1": 1, "k_$.-9": 1, ключ: 1, "x\u0000y": 1 }, STRAY),
    );
    expect(found).toEqual([
      "Recorded: a?b?1 is not an option of @D",
      "Recorded: k_$.-9 is not an option of @D",
      "Recorded: ключ is not an option of @D",
      "Recorded: x?y is not an option of @D",
    ]);
  });

  it("cuts a key over sixty characters and keeps one of exactly sixty", () => {
    const sixty = "q".repeat(60);
    const found = messagesOf(recorded("D", { [sixty]: 1, [`${sixty}q`]: 1 }));
    expect(found).toEqual([
      `Recorded: ${sixty} is not an option of @D`,
      `Recorded: ${sixty}… is not an option of @D`,
    ]);
  });

  it("calls a class without a name anonymous, in the message and in the nodes", () => {
    const anonymous = ((): Class =>
      class {
        readonly kind = "anonymous";
      })();
    recordOptionKeys(anonymous, "D", { stray: 1 }, NONE);

    const [only, ...rest] = unknownOptionViolations([anonymous]);

    expect(rest).toEqual([]);
    expect(only).toEqual({
      code: "decorator.unknown-option",
      message: "(anonymous class): stray is not an option of @D",
      nodes: ["(anonymous class)"],
    });
  });

  it("names the class and the code of a stray key of a named class", () => {
    const [only] = unknownOptionViolations([recorded("D", { stray: 1 })]);
    expect(only).toEqual({
      code: "decorator.unknown-option",
      message: "Recorded: stray is not an option of @D",
      nodes: ["Recorded"],
    });
  });

  it("puts a nested bag in the message, and says where a moved key belongs only at the top", () => {
    const inner = optionKeys<{ x?: 1; moved?: 1 }>()(["x", "moved"]);
    const outer = optionKeys<{ bag?: 1; top?: 1 }>()(["bag", "top"], { bag: inner });
    const found = messagesOf(recorded("D", { bag: { x: 1, bogus: 1 }, moved: 1 }, outer));
    expect(found).toEqual([
      "Recorded: bogus is not an option of @D (in bag)",
      "Recorded: moved is not an option of @D — move it into bag: { moved: … }",
    ]);
  });
});

describe("the factory values among a decorator's options", () => {
  const DRIVER = optionKeys<{ baseUrl?: 1; headers?: 1 }>()(["baseUrl", "headers"], {
    headers: optionKeys<{ x?: 1 }>()(["x"]),
  });

  it("reports the stray key of a driver under the class that holds it, with the name of its options", () => {
    const driver = {};
    recordOptionKeys(driver, "OpenRouterDriver", { baseURL: "u", baseUrl: "u" }, DRIVER);
    const holder = recorded("ModelProvider", { name: "my-provider", driver }, ALLOW);

    const [only, ...rest] = unknownOptionViolations([holder]);

    expect(rest).toEqual([]);
    expect(only).toEqual({
      code: "decorator.unknown-option",
      message:
        "Recorded (my-provider): baseURL is not an option of OpenRouterDriver(…) (in @ModelProvider driver) — did you mean baseUrl?",
      nodes: ["Recorded"],
    });
  });

  it("names the bag of a driver option and shows a long or odd name and field", () => {
    const driver = {};
    recordOptionKeys(driver, "Driver", { headers: { x: 1, qqq: 1 } }, DRIVER);
    const holder = recorded("P", { name: "a b", ["f".repeat(61)]: driver }, ALLOW);

    expect(messagesOf(holder)).toEqual([
      `Recorded: ${"f".repeat(60)}… is not an option of @P`,
      `Recorded (a?b): qqq is not an option of Driver(…) (in headers of @P ${"f".repeat(60)}…)`,
    ]);
  });

  it("leaves the name out when the options carry none, or one that is not a string", () => {
    const driver = {};
    recordOptionKeys(driver, "Driver", { nope: 1 }, DRIVER);
    const nameless = messagesOf(recorded("P", { driver }, ALLOW));
    const numbered = messagesOf(recorded("P", { name: 7, driver }, ALLOW));

    expect(nameless).toEqual(["Recorded: nope is not an option of Driver(…) (in @P driver)"]);
    expect(numbered).toEqual(nameless);
  });

  it("reads no factory value of options that are no bag", () => {
    const driver = {};
    recordOptionKeys(driver, "Driver", { nope: 1 }, DRIVER);
    for (const options of [undefined, null, "text", 7, [driver], [{ driver }]]) {
      expect(messagesOf(recorded("P", options, ALLOW))).toEqual([]);
    }
  });

  it("reads a value that is a bag, not a class, a list, null or a primitive", () => {
    @Marked
    class WithStray {}
    function Marked(target: Class): void {
      recordOptionKeys(target, "Inner", { stray: 1 }, NONE);
    }
    const driver = {};
    recordOptionKeys(driver, "Driver", { nope: 1 }, DRIVER);
    const list = [driver];
    const holder = recorded(
      "P",
      { cls: WithStray, list, nothing: null, text: "t", n: 3, driver },
      ALLOW,
    );

    // the class is the walk's own: once, and no `(…)` line of the holder for it; a list holds no factory
    expect(messagesOf(holder).sort()).toEqual([
      "Recorded: nope is not an option of Driver(…) (in @P driver)",
      "WithStray: stray is not an option of @Inner",
    ]);
  });
});

describe("the walk", () => {
  it("reports a class listed twice, or in a cycle, once", () => {
    const stray = recorded("S", { stray: 1 });
    const cyclic: Loose = {};
    cyclic.again = cyclic;
    cyclic.stray = stray;
    const holder = recorded("H", { first: stray, second: stray, cyclic }, ALLOW);

    expect(messagesOf(holder)).toEqual(["Recorded: stray is not an option of @S"]);
  });

  it("goes into lists, plain objects and objects without a prototype, not into other objects", () => {
    const hidden = recorded("Hidden", { hidden: 1 });
    class Instance {
      readonly held = hidden;
    }
    const bare = Object.create(null) as Record<string, unknown>;
    const shown = recorded("Shown", { shown: 1 });
    bare.one = recorded("Bare", { bare: 1 });
    const holder = recorded(
      "H",
      {
        list: [[shown]],
        object: { deeper: { one: shown } },
        bare,
        instance: new Instance(),
        map: new Map([[1, hidden]]),
      },
      ALLOW,
    );

    expect(messagesOf(holder)).toEqual([
      "Recorded: shown is not an option of @Shown",
      "Recorded: bare is not an option of @Bare",
    ]);
  });

  it("follows the parent class of a class", () => {
    const parent = recorded("Parent", { up: 1 });
    class Child extends parent {}

    expect(messagesOf(Child)).toEqual(["Recorded: up is not an option of @Parent"]);
  });

  const nested = (arrays: number, leaf: Class): unknown => {
    let value: unknown = leaf;
    for (let i = 0; i < arrays; i++) value = [value];
    return value;
  };

  it("goes eight levels deep and no deeper", () => {
    const inside = recorded("Deep", { deep: 1 });
    // the class, its options, the value of `items`, then one level to each list around the leaf
    expect(messagesOf(recorded("H", { items: nested(6, inside) }, ALLOW))).toEqual([
      "Recorded: deep is not an option of @Deep",
    ]);
    expect(
      messagesOf(recorded("H", { items: nested(7, recorded("Deep", { deep: 1 })) }, ALLOW)),
    ).toEqual([]);
  });

  it("looks at twenty thousand things and no more", () => {
    const filler = (count: number): Loose[] => Array.from({ length: count }, () => ({}));
    const reaches = (count: number): boolean => {
      const last = recorded("Last", { last: 1 });
      // the holder, its options and the list make three; each filler is one; the last class is the next
      return messagesOf(recorded("H", { items: [...filler(count), last] }, ALLOW)).length === 1;
    };

    expect(reaches(19_996)).toBe(true);
    expect(reaches(19_997)).toBe(false);
  });
});

describe("what a workflow's analysis reads: the arbiters of its launches", () => {
  class AnswerDto {
    @Text({ prompt: "an answer" })
    answer!: string;
  }

  function workflowWith(arbiterOptions: Loose): Class {
    @Agent({
      name: "o-ans-agent",
      description: "A",
      prompt: inline("A."),
      model: "local/llama",
      modelProvider: LocalModelProvider,
      output: AnswerDto,
    })
    class AnsAgent {}
    @Arbiter(
      loose({
        name: "o-ans-arbiter",
        model: "local/llama",
        modelProvider: LocalModelProvider,
        prompt: inline("Count it."),
        criteria: [{ target: AnsAgent, prompt: "ok" }],
        ...arbiterOptions,
      }),
    )
    class AnsArbiter {}
    @WorkflowStart({
      name: "o-ans-start-workflow-start",
      description: "q",
      input: WorkflowStartTextDto,
    })
    class AnsStart {}
    @Action({
      timeout: seconds(30),
      name: "o-ans-finish-action",
      description: "f",
      effect: "read-only",
      input: { answers: listOf(AnswerDto) },
      output: WorkflowFinishTextDto,
    })
    class AnsAction {
      execute(i: { readonly answers: readonly Tracked<AnswerDto>[] }): WorkflowFinishTextDto {
        return { text: String(i.answers.length) };
      }
    }
    @WorkflowFinish({
      name: "o-ans-finish-workflow-finish",
      description: "f",
      output: WorkflowFinishTextDto,
    })
    class AnsFinish {}
    @Workflow({
      defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
      name: "o-ans-workflow",
      modelProvider: LocalModelProvider,
      version: "1.0.0",
      runTtl: days(7),
      historyTtl: Ttl.Forever,
      flow: [
        onStart(AnsStart)
          .inParallel([toAgent(AnsAgent), toAgent(AnsAgent)])
          .arbitratedBy(AnsArbiter)
          .joinQuorum({ min: 2 })
          .toAction(AnsAction)
          .toFinish(AnsFinish),
      ],
    })
    class AnsWorkflow {}
    return AnsWorkflow;
  }

  it("names a stray key of an arbiter, which no node of the graph is", () => {
    const failure = ((): unknown => {
      try {
        analyseWorkflow(workflowWith({ stray: 1 }));
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    if (!(failure instanceof ConfigError.GraphRules)) throw new Error("the analysis did not fail");
    expect(failure.violations.map((one) => one.message)).toEqual([
      "o-ans-workflow: AnsArbiter: stray is not an option of @Arbiter",
    ]);
  });
});
