/**
 * #863, #1467: `agboss eval plan --affected` on a suite of one node (an agent alone) — what it is now: the digest of the classes
 * it touched, the cases of the tier it runs, a project policy or a surface that cannot be hashed, a closure that may miss code.
 * The node suite cannot run without a model, so its baseline is written from what `eval surfaces` says; the rest is the real thing.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EvalTier } from "@agboss/core/eval";
import { baselineTextOf, type BaselineRuntime } from "../../src/eval/baseline-compact.js";
import { baselineOf, caseOf, sectionOf } from "../eval/baseline-fixtures.js";
import { agboss, envelope } from "./agboss.js";

const SOURCE = new URL("../fixtures/cli/affected", import.meta.url).pathname;
const FRAMEWORK_FIXTURES = new URL("../../../agboss/tests/flow/fixtures/", import.meta.url)
  .pathname;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NODE_SUITE = `import { EvalSuite, EvalTier, evalCase, toolCall } from "@agboss/core/eval";
import { LookupAgent, LookupTool } from "../desk.application.js";

@EvalSuite({
  name: "node-eval-suite",
  description: "The lookup agent alone, its tool answered by the case",
  target: LookupAgent,
  cases: [
    evalCase({
      name: "core-case",
      input: "Where is order 7?",
      given: { tools: [{ tool: LookupTool, returns: [{ status: "shipped" }] }] },
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
    }),
    evalCase({
      name: "full-case",
      input: "And order 7 again?",
      given: { tools: [{ tool: LookupTool, returns: [{ status: "shipped" }] }] },
      tools: { required: [toolCall(LookupTool, { orderId: "7" })] },
      tier: EvalTier.Full,
    }),
  ],
})
export class NodeEvalSuite {}
`;

interface Project {
  readonly root: string;
  readonly app: string;
  readonly eval: (...args: string[]) => ReturnType<typeof agboss>;
  readonly edit: (file: string, from: string, to: string) => void;
}

function projectAt(root: string): Project {
  const app = join(root, "desk.application.ts");
  return {
    root,
    app,
    eval: (...args) =>
      agboss(["eval", ...args, "--application", app, "--trigger", "local"], root, {}, true),
    edit: (file, from, to) => {
      const path = join(root, file);
      const text = readFileSync(path, "utf8");
      if (!text.includes(from)) throw new Error(`${file} has no "${from}"`);
      writeFileSync(path, text.replace(from, to));
    },
  };
}

/** The affected fixture project with a node suite beside its two workflow suites. */
function project(): Project {
  const root = mkdtempSync(join(tmpdir(), "agboss-affected-node-"));
  roots.push(root);
  cpSync(SOURCE, root, { recursive: true });
  const app = join(root, "desk.application.ts");
  writeFileSync(
    app,
    readFileSync(app, "utf8").replaceAll(
      "../../../../../agboss/tests/flow/fixtures/",
      FRAMEWORK_FIXTURES,
    ),
  );
  writeFileSync(join(root, "eval-suites/node.eval-suite.ts"), NODE_SUITE);
  return projectAt(root);
}

/** The same project in a folder of its own: a suite's module is loaded once per process. */
function copied(from: Project): Project {
  const root = mkdtempSync(join(tmpdir(), "agboss-affected-node-"));
  roots.push(root);
  cpSync(from.root, root, { recursive: true });
  return projectAt(root);
}

/** What the node suite is now, by the `eval surfaces` of the project: its items' hashes. */
async function surfacesOf(one: Project): Promise<Record<string, string>> {
  const call = await agboss(
    ["eval", "surfaces", "--suite", "node-eval-suite", "--application", one.app, "--json"],
    one.root,
  );
  const surfaces = (envelope(call).result as { surfaces: { itemId: string; hash: string }[] })
    .surfaces;
  return Object.fromEntries(surfaces.map((one) => [one.itemId, one.hash]));
}

/** A project whose node suite has a baseline that is exactly what the suite is now, the runtime of a workflow suite's own baseline. */
async function saved(): Promise<Project> {
  const one = project();
  const run = await one.eval("run", "--suite", "steady-eval-suite", "--save-baseline");
  expect(run.code).toBe(0);
  const steady = JSON.parse(
    readFileSync(join(one.root, "eval-suites/baselines/steady-eval-suite.baseline.json"), "utf8"),
  ) as { sections: { core: { runtime: BaselineRuntime } } };
  const { applicationDigest: _workflowOnly, ...runtime } = steady.sections.core
    .runtime as BaselineRuntime & {
    applicationDigest?: string;
  };
  const surfaces = await surfacesOf(one);
  const only = (keep: (id: string) => boolean) =>
    Object.fromEntries(Object.entries(surfaces).filter(([id]) => keep(id)));
  const core = sectionOf([caseOf("core-case")], {
    surfaces: only((id) => id !== "case:node-eval-suite/full-case"),
    runtime,
  });
  const full = sectionOf([caseOf("core-case"), caseOf("full-case", { tier: EvalTier.Full })], {
    surfaces,
    runtime,
  });
  mkdirSync(join(one.root, "eval-suites/baselines"), { recursive: true });
  writeFileSync(
    join(one.root, "eval-suites/baselines/node-eval-suite.baseline.json"),
    baselineTextOf({ ...baselineOf({ core, full }), suite: "node-eval-suite" }),
  );
  return one;
}

interface Planned {
  readonly suite: string;
  readonly kind: string;
  readonly isAffected: boolean | null;
  readonly reasons: readonly Record<string, unknown>[];
}

const planOf = async (one: Project, ...args: string[]): Promise<Planned> => {
  const call = await one.eval("plan", "--json", "--affected", ...args);
  expect(call.code).toBe(0);
  const found = (envelope(call).result as { suites: Planned[] }).suites.find(
    (suite) => suite.suite === "node-eval-suite",
  );
  if (found === undefined) throw new Error("the plan has no node suite");
  return found;
};

describe("eval plan --affected on a suite of one node", () => {
  it("proves a suite unchanged when its baseline is what it is now, at the tier of the run: a full case is no item of a core run", async () => {
    const one = await saved();

    for (const args of [[], ["--tier", "core"], ["--tier", "full"]])
      expect(await planOf(one, ...args), args.join(" ")).toMatchObject({
        kind: "node",
        isAffected: false,
        reasons: [],
      });
  });

  it("names a case that changed, and no other: a case of the other tier is not looked at", async () => {
    const one = await saved();
    const next = copied(one);
    next.edit("eval-suites/node.eval-suite.ts", "Where is order 7?", "Where is order 7 now?");
    const changed = await planOf(next);

    expect(changed.isAffected).toBe(true);
    expect(changed.reasons.map((reason) => reason.itemId)).toEqual([
      "case:node-eval-suite/core-case",
    ]);
    expect(changed.reasons[0]).toMatchObject({ code: "surface-changed" });

    const other = copied(one);
    other.edit("eval-suites/node.eval-suite.ts", "And order 7 again?", "And order 8?");
    expect((await planOf(other, "--tier", "core")).isAffected).toBe(false);
    expect((await planOf(other, "--tier", "full")).reasons.map((reason) => reason.itemId)).toEqual([
      "case:node-eval-suite/full-case",
    ]);
  });

  it("is affected by a project policy that cannot be hashed: a surface that cannot be hashed, and the policy it was recorded at", async () => {
    const one = await saved();
    writeFileSync(join(one.root, "gates.yaml"), "policy: [unclosed\n");

    const found = await planOf(one);

    expect(found.isAffected).toBe(true);
    expect(found.reasons).toEqual([
      {
        code: "surface-unhashable",
        message: "[eval.surface-uncanonical] gates.yaml: a policy that is not valid YAML",
      },
      expect.objectContaining({ code: "runtime-changed", part: "projectPolicy" }),
    ]);
  });

  it("is affected by a surface that cannot be hashed: a hook that reads what is outside it, with the words of the refusal", async () => {
    const one = await saved();
    const next = copied(one);
    next.edit(
      "eval-suites/node.eval-suite.ts",
      "@EvalSuite({",
      "const OUTSIDE = 1;\n\n@EvalSuite({\n  beforeAttempt: () => OUTSIDE,",
    );

    const found = await planOf(next);

    expect(found.isAffected).toBe(true);
    expect(found.reasons).toEqual([
      {
        code: "surface-unhashable",
        message:
          "[eval.surface-uncanonical] (root): a function that reads OUTSIDE from outside itself: its source does not say what they hold",
      },
    ]);
  });

  it("is affected by a change of the project policy it was recorded at, naming the part", async () => {
    const one = await saved();
    writeFileSync(join(one.root, "model.config.yaml"), "models: {}\n");

    expect((await planOf(one)).reasons).toEqual([
      expect.objectContaining({ code: "runtime-changed", part: "projectPolicy" }),
    ]);
  });

  it("says nothing of the suite's own file when the application does not reach it, and a baseline with no runtime is unrecorded", async () => {
    const one = await saved();
    const baseline = join(one.root, "eval-suites/baselines/node-eval-suite.baseline.json");
    const raw = JSON.parse(readFileSync(baseline, "utf8")) as {
      sections: Record<string, { runtime?: unknown }>;
    };
    for (const section of Object.values(raw.sections)) delete section.runtime;
    writeFileSync(baseline, JSON.stringify(raw));

    expect((await planOf(one)).reasons).toEqual([{ code: "runtime-unrecorded" }]);
  });
});
