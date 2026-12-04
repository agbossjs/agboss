import { dirname, relative } from "node:path/posix";
import type { FileToWrite } from "./write.js";

/**
 * The draft test of a component (#998): a file of `todo`s that names the runner of the component's
 * kind and the import to write, and asserts nothing — so the test-presence check of the project gate
 * (#997) tells it is not a test yet (`[test.incomplete]`) until the assertions are authored. Never a
 * tautology: a draft that passed would be a lie about the component.
 */

/** What a draft says of one decorator: the runner, and what a first test of it checks. */
interface Draft {
  readonly runner: string;
  readonly call: string;
  readonly todos: readonly string[];
}

const UNIT = (call: string, ...todos: string[]): Draft => ({ runner: "testUnit", call, todos });

const DRAFTS: Readonly<Record<string, (className: string) => Draft>> = {
  Tool: (c) =>
    UNIT(
      `await testUnit(${c})({ /* the tool's input */ })`,
      "returns its output for a valid input",
      "fails on an input it cannot serve",
    ),
  Action: (c) =>
    UNIT(
      `await testUnit(${c})({ /* the action's input */ })`,
      "returns its output for a valid input",
      "does what its effect declares, once",
    ),
  Router: (c) =>
    UNIT(
      `await testUnit(${c})({ /* what it decides on */ })`,
      "picks the route for each kind of input",
    ),
  Arbiter: (c) =>
    UNIT(
      `await testUnit(${c}).isMeaningful(/* an answer */)`,
      "counts an answer that is meaningful",
      "rejects one that is not",
    ),
  Judge: (c) =>
    UNIT(
      `await testUnit(${c})({ /* the judged output */ })`,
      "passes a good output",
      "fails a bad one with a reason",
    ),
  Rag: (c) =>
    UNIT(
      `await testUnit(${c}, { documents: [/* fixtures */] })("a query")`,
      "finds the document a query asks for",
    ),
  Channel: (c) =>
    UNIT(
      `await testUnit(${c}).send(/* the ask */)`,
      "sends what it is asked",
      "answers with the outcome its target waits for",
    ),
  Guardrail: (c) =>
    UNIT(
      `await testUnit(${c}).check(/* the text */)`,
      "passes what is fine",
      "blocks what it must",
    ),
  PiiPolicy: (c) =>
    UNIT(
      `await testUnit(${c}).findMatches(/* a text */)`,
      "finds what it protects",
      "leaves other text alone",
    ),
  Budget: (c) => UNIT(`await testUnit(${c}).maxSpend()`, "limits what it says it limits"),
  Service: (c) => ({
    runner: "testService",
    call: `const service = testService(${c});`,
    todos: ["does what its effect declares"],
  }),
  Agent: (c) => ({
    runner: "testAgent",
    call: `const agent = await testAgent(${c}); agent.mockModel().thenReturn(replyWith(/* its answer */))`,
    todos: ["answers a typical request", "reads the prompt it declares"],
  }),
  Workflow: (c) => ({
    runner: "testWith",
    call: `const test = testWith(/* the application */); test("…", async ({ app }) => { await app.execute(/* a start of ${c} */) })`,
    todos: ["follows its path from each start to its finishes"],
  }),
};

/** The draft kind of a decorator or of an abstract class that makes a component. */
const KIND_OF: Readonly<Record<string, string>> = {
  InputGuardrail: "Guardrail",
  OutputGuardrail: "Guardrail",
  Injectable: "Service",
  ChannelListener: "Service",
  Observer: "Service",
  A2AAgent: "Service",
};

/** The first-test notes of a decorator; a decorator with none gets the generic unit draft. */
function draftOf(decorator: string, className: string): Draft {
  const make = DRAFTS[KIND_OF[decorator] ?? decorator];
  return (
    make?.(className) ??
    UNIT(`await testUnit(${className})(/* its input */)`, "does what it is declared to do")
  );
}

/** The draft test file of the classes of one source file, next to where its tests go. */
export function draftTestFile(
  testPath: string,
  sourcePath: string,
  classes: readonly { readonly className: string; readonly decorator: string }[],
): FileToWrite {
  const from = relative(dirname(testPath), sourcePath).replace(/\.ts$/u, ".js");
  const module = from.startsWith(".") ? from : `./${from}`;
  const drafts = classes.map(({ className, decorator }) => ({
    className,
    draft: draftOf(decorator, className),
  }));
  const runners = [...new Set(drafts.map(({ draft }) => draft.runner))].join(", ");
  const names = drafts.map(({ className }) => className).join(", ");
  const blocks = drafts.map(({ className, draft }) =>
    [
      `describe(${className}.name, () => {`,
      `  // ${draft.call}`,
      ...draft.todos.map((title) => `  it.todo("${title}");`),
      "});",
    ].join("\n"),
  );
  return {
    path: testPath,
    content: [
      "// A draft (agboss generate test): todos, no assertions. Write the tests with the runner below;",
      "// `agboss gate check` does not count this file until a test asserts something.",
      `// import { ${runners} } from "@agboss/core/testing";`,
      'import { describe, it } from "vitest";',
      `import { ${names} } from "${module}";`,
      "",
      ...blocks.flatMap((block) => [block, ""]),
    ].join("\n"),
  };
}
