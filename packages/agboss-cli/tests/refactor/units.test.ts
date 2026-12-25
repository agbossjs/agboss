/**
 * #1625 AC2 / AC3 — the pure parts of rename and remove: the names, the edits of the text, the unwiring, the
 * relative paths of moved files and the files that go with a component.
 */
import { describe, expect, it } from "vitest";
import { applyEdits } from "../../src/refactor/edits.js";
import { moveCandidates, planMoves, renamedPath } from "../../src/refactor/moves.js";
import { pascalOf, stemOf, suffixOf, validNewName } from "../../src/refactor/names.js";
import { specifierEdits } from "../../src/refactor/specifiers.js";
import { unwireEdits, withoutUnusedImport } from "../../src/refactor/unwire.js";
import { VirtualWorkspace } from "../../src/refactor/virtual-workspace.js";
import { kebabOf } from "../../src/targets/component-targets.js";

describe("AC2: names", () => {
  it("AC2: kebab and Pascal case round-trip for the generated names", () => {
    expect(kebabOf("BillingAgent")).toBe("billing-agent");
    expect(kebabOf("TextWorkflowStart")).toBe("text-workflow-start");
    expect(kebabOf("HTTPTool")).toBe("http-tool");
    expect(pascalOf("intake-agent")).toBe("IntakeAgent");
    expect(suffixOf("WorkflowStart")).toBe("-workflow-start");
    expect(stemOf("refund-tool", "Tool")).toBe("refund");
  });

  it.each([
    ["intake", "Agent"],
    ["Intake-Agent", "Agent"],
    ["intake_agent", "Agent"],
    ["-agent", "Agent"],
    ["agent", "Agent"],
    ["intake-tool", "Agent"],
    ["1-agent", "Agent"],
  ])("AC2: %s is no name for an %s: refactor.invalid-name", (name, decorator) => {
    expect(() => validNewName(name, decorator)).toThrowError(
      expect.objectContaining({ code: "refactor.invalid-name", kind: "usage" }),
    );
  });

  it("AC2: a kebab name ending with the kind is the name", () => {
    expect(validNewName("intake-agent", "Agent")).toBe("intake-agent");
    expect(validNewName("a1-b2-agent", "Agent")).toBe("a1-b2-agent");
    expect(validNewName("start-workflow-start", "WorkflowStart")).toBe("start-workflow-start");
  });
});

describe("AC2: edits", () => {
  it("AC2: edits apply from the last to the first so the offsets hold", () => {
    const edits = [
      { file: "a", start: 0, end: 3, text: "ONE" },
      { file: "a", start: 8, end: 13, text: "THREE!" },
    ];

    expect(applyEdits("one two three", edits)).toBe("ONE two THREE!");
  });
});

describe("AC2: the files that go with a component", () => {
  const all = [
    "src/agents/billing/billing.agent.ts",
    "src/agents/billing/billing.prompt.md",
    "src/agents/billing/billing.agent.prompt.md",
    "src/agents/billing/billing-helpers.ts",
    "src/tools/billing.tool.ts",
    "tests/agents/billing/billing.agent.test.ts",
    "tests/agents/billing/billing.tool.test.ts",
    "src/other/billing.prompt.md",
  ];

  it("AC2: the source, its prompt beside it and its tests (of its kind), nothing else", () => {
    expect(moveCandidates(all, "src/agents/billing/billing.agent.ts", "billing", "agent")).toEqual([
      "src/agents/billing/billing.agent.ts",
      "src/agents/billing/billing.prompt.md",
      "src/agents/billing/billing.agent.prompt.md",
      "tests/agents/billing/billing.agent.test.ts",
    ]);
  });

  it("AC2: the new stem replaces the old, a taken name is a conflict", () => {
    const workspace = new VirtualWorkspace("/nowhere");
    workspace.write("src/a/invoice.agent.ts", "x");
    expect(renamedPath("src/a/custom-file.agent.ts", "billing", "invoice")).toBe(
      "src/a/custom-file.agent.ts",
    );

    const { moves, conflicts } = planMoves(
      workspace,
      ["src/a/billing.agent.ts", "src/a/billing.prompt.md"],
      "billing",
      "invoice",
    );

    expect(renamedPath("src/a/billing.prompt.md", "billing", "invoice")).toBe(
      "src/a/invoice.prompt.md",
    );
    expect([...moves]).toEqual([
      ["src/a/billing.agent.ts", "src/a/invoice.agent.ts"],
      ["src/a/billing.prompt.md", "src/a/invoice.prompt.md"],
    ]);
    expect(conflicts).toEqual(["src/a/invoice.agent.ts"]);
  });
});

describe("AC2: relative paths of moved files", () => {
  const moves = new Map([
    ["src/agents/billing.agent.ts", "src/agents/invoice.agent.ts"],
    ["src/agents/billing.prompt.md", "src/agents/invoice.prompt.md"],
  ]);

  it("AC2: an import, a prompt path and a dynamic import follow the file; others are left alone", () => {
    const text = [
      'import { BillingAgent } from "./agents/billing.agent.js";',
      'import { Other } from "./agents/other.agent.js";',
      'const prompt = "./agents/billing.prompt.md";',
      'const later = import("./agents/billing.agent.js");',
      'const plain = "not/relative";',
    ].join("\n");

    const next = applyEdits(text, specifierEdits("src/x.ts", "src/x.ts", text, moves));

    expect(next).toBe(
      [
        'import { BillingAgent } from "./agents/invoice.agent.js";',
        'import { Other } from "./agents/other.agent.js";',
        'const prompt = "./agents/invoice.prompt.md";',
        'const later = import("./agents/invoice.agent.js");',
        'const plain = "not/relative";',
      ].join("\n"),
    );
  });

  it("AC2: a file that moves to another folder has its other relative imports rewritten from there", () => {
    const text = 'import { Other } from "./other.agent.js";\nimport "../shared/x.js";\n';

    const next = applyEdits(
      text,
      specifierEdits("src/agents/a.ts", "src/agents/deep/a.ts", text, new Map()),
    );

    expect(next).toBe('import { Other } from "../other.agent.js";\nimport "../../shared/x.js";\n');
  });
});

describe("AC3: unwiring", () => {
  const unwired = (text: string): string =>
    withoutUnusedImport(
      "a.ts",
      applyEdits(text, unwireEdits("a.ts", text, "RefundTool")),
      "RefundTool",
    );

  it("AC3: the class leaves the arrays of a decorator, first, middle and last, and its import goes", () => {
    const text = (list: string): string =>
      `import { Agent } from "@agboss/core";\nimport { RefundTool } from "./refund.tool.js";\nimport { Other } from "./other.js";\n@Agent({ name: "a", tools: [${list}] })\nexport class A {}\n`;

    expect(unwired(text("RefundTool, Other"))).toContain("tools: [Other]");
    expect(unwired(text("Other, RefundTool"))).toContain("tools: [Other]");
    expect(unwired(text("Other, RefundTool, Other"))).toContain("tools: [Other, Other]");
    expect(unwired(text("RefundTool"))).toContain("tools: []");
    expect(unwired(text("RefundTool"))).not.toContain("RefundTool");
  });

  it("AC3: a side branch .onRoute(toAgent(X)…) is a whole call of the chain: it goes, the others stay", () => {
    const text = [
      'import { RefundTool } from "./refund.tool.js";',
      "export const flow = onStart(S)",
      "  .toRouter(R)",
      "  .onRoute(toAgent(RefundTool).toFinish(F))",
      "  .onRoute(toAgent(Other).toFinish(F));",
      "",
    ].join("\n");

    expect(unwired(text)).toBe(
      [
        "export const flow = onStart(S)",
        "  .toRouter(R)",
        "  .onRoute(toAgent(Other).toFinish(F));",
        "",
      ].join("\n"),
    );
  });

  it("AC3: a reference that is no array element and no side branch is left (the check refuses it); the import stays then", () => {
    const text =
      'import { RefundTool } from "./refund.tool.js";\nexport const keep = [RefundTool];\n';

    expect(unwireEdits("a.ts", text, "RefundTool")).toEqual([]);
    expect(unwired(text)).toBe(text);
  });

  it("AC3: an import of several names loses only the one", () => {
    const text = 'import { A, RefundTool, B } from "./x.js";\nexport const x = [A, B];\n';

    expect(withoutUnusedImport("a.ts", text, "RefundTool")).toBe(
      'import { A, B } from "./x.js";\nexport const x = [A, B];\n',
    );
    expect(
      withoutUnusedImport("a.ts", 'import { A, RefundTool } from "./x.js";\n', "RefundTool"),
    ).toBe('import { A } from "./x.js";\n');
    expect(
      withoutUnusedImport(
        "a.ts",
        'import D, { RefundTool } from "./x.js";\nexport const d = D;\n',
        "RefundTool",
      ),
    ).toBe('import D from "./x.js";\nexport const d = D;\n');
  });
});
