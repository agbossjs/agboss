/**
 * #1464: where `gate run` stops after the language and the compatibility stage, what it prints on the way and the
 * exit code of each stop — the layers' own findings are given, so each rule is read on its own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LanguageCheck } from "../../src/cli/check-language.js";
import { problemBlock, warningText, type CheckProblem } from "../../src/cli/check-problems.js";
import type { CommandContext } from "../../src/cli/context.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const compatibilityFindings = vi.fn();
vi.mock("../../src/cli/check-compatibility.js", () => ({
  compatibilityFindings: (...args: unknown[]) => compatibilityFindings(...args) as unknown,
}));

const { compatibilityStop, languageStop, promotedText } =
  await import("../../src/cli/gate-stop.js");

const problem = (file: string, code: string, message: string): CheckProblem => ({
  file,
  code,
  message,
});

const said: string[] = [];
const context = asFixture<CommandContext>({ say: (line: string) => said.push(line) });

const languageOf = (parts: Partial<LanguageCheck> = {}): LanguageCheck =>
  asFixture<LanguageCheck>({
    file: "src/app.ts",
    assembly: { kind: "ok", assembled: { name: "assembled" } },
    problems: [],
    warnings: [],
    ...parts,
  });

const policyOf = (parts: Record<string, unknown>): GatesPolicy => asFixture<GatesPolicy>(parts);

beforeEach(() => {
  said.length = 0;
  compatibilityFindings.mockReset();
});

describe("a warning the policy promoted", () => {
  it("is printed as an error that says gates.yaml promoted it", () => {
    const warning = problem("a.ts", "w.x", "something");

    expect(promotedText(warning)).toBe(
      warningText(warning).replace("warning:", "error (warning promoted by gates.yaml):"),
    );
    expect(promotedText(warning)).toContain("error (warning promoted by gates.yaml): ");
    expect(promotedText(warning)).not.toContain("warning:");
  });
});

describe("the compatibility stage", () => {
  const against = ["snapshots/v1.json"];

  it("is no stage for a policy that names no snapshot, nor for an application that did not assemble", () => {
    expect(compatibilityStop(context, languageOf(), policyOf({}))).toEqual({ ran: false });
    expect(
      compatibilityStop(context, languageOf(), policyOf({ compatibility: { against: [] } })),
    ).toEqual({ ran: false });
    expect(
      compatibilityStop(
        context,
        languageOf({ assembly: asFixture<LanguageCheck["assembly"]>({ kind: "failed" }) }),
        policyOf({ compatibility: { against } }),
      ),
    ).toEqual({ ran: false });
    expect(compatibilityFindings).not.toHaveBeenCalled();
  });

  it("compares the assembled application with the snapshots the policy names", () => {
    compatibilityFindings.mockReturnValue({ problems: [], warnings: [] });

    expect(
      compatibilityStop(context, languageOf(), policyOf({ compatibility: { against } })),
    ).toEqual({
      ran: true,
    });

    expect(compatibilityFindings).toHaveBeenCalledWith(
      context,
      "src/app.ts",
      { name: "assembled" },
      against,
    );
    expect(said).toEqual([]);
  });

  it("stops with the compatibility exit on an incompatibility, printing each problem", () => {
    const problems = [
      problem("a.ts", "compat.removed", "a field is gone"),
      problem("b.ts", "compat.retyped", "a field changed type"),
    ];
    compatibilityFindings.mockReturnValue({ problems, warnings: [problem("c.ts", "w", "late")] });

    const result = compatibilityStop(
      context,
      languageOf(),
      policyOf({ compatibility: { against } }),
    );

    expect(said).toEqual(problems.map(problemBlock));
    expect(result.ran).toBe(true);
    expect(result.stop?.failedStage).toBe("compatibility");
    expect(result.stop?.promoted).toBeUndefined();
    expect(result.stop?.failure).toMatchObject({
      kind: "compatibility",
      code: "check.incompatible",
      message: "2 compatibility problem(s) in src/app.ts",
    });
  });

  it("prints the warnings of the layer and goes on when the policy does not promote them", () => {
    const warnings = [problem("a.ts", "federation.version-not-bumped", "bump it")];
    compatibilityFindings.mockReturnValue({ problems: [], warnings });

    for (const policy of [
      { compatibility: { against } },
      { compatibility: { against, warnings: "warn" } },
    ]) {
      said.length = 0;
      expect(compatibilityStop(context, languageOf(), policyOf(policy))).toEqual({ ran: true });
      expect(said).toEqual(warnings.map(warningText));
    }
  });

  it("stops with the gate exit when the policy promotes the layer's warnings to errors", () => {
    const warnings = [
      problem("a.ts", "federation.version-not-bumped", "bump it"),
      problem("b.ts", "federation.x", "other"),
    ];
    compatibilityFindings.mockReturnValue({ problems: [], warnings });

    const result = compatibilityStop(
      context,
      languageOf(),
      policyOf({ compatibility: { against, warnings: "error" } }),
    );

    expect(said).toEqual(warnings.map(promotedText));
    expect(result.ran).toBe(true);
    expect(result.stop).toMatchObject({ failedStage: "compatibility", promoted: true });
    expect(result.stop?.failure).toMatchObject({
      kind: "gate",
      code: "gate.warnings-promoted",
      message:
        "2 warning(s) of the compatibility layer, an error under compatibility: { warnings: error } in gates.yaml",
    });
  });
});

describe("the compatibility stage and its policy", () => {
  const against = ["snapshots/v1.json"];

  it("passes with no warning at all where the policy would promote them: nothing is promoted that is not there", () => {
    compatibilityFindings.mockReturnValue({ problems: [], warnings: [] });

    expect(
      compatibilityStop(
        context,
        languageOf(),
        policyOf({ compatibility: { against, warnings: "error" } }),
      ),
    ).toEqual({ ran: true });
    expect(said).toEqual([]);
  });

  it("is no stage where the policy has a compatibility line that names no snapshot", () => {
    expect(
      compatibilityStop(context, languageOf(), policyOf({ compatibility: { warnings: "error" } })),
    ).toEqual({ ran: false });
    expect(compatibilityFindings).not.toHaveBeenCalled();
  });
});

describe("the language stage", () => {
  it("stops with the language exit on a problem, printing each as file, code and message", () => {
    const language = languageOf({
      problems: [
        problem("a.ts", "graph.dead-end", "no way out"),
        problem("b.ts", "graph.cycle", "loops"),
      ],
      warnings: [problem("c.ts", "w.x", "ignored while there are errors")],
    });

    const stop = languageStop(context, language, policyOf({ language: { warnings: "error" } }));

    expect(said).toEqual(["a.ts graph.dead-end no way out", "b.ts graph.cycle loops"]);
    expect(stop?.failedStage).toBe("language");
    expect(stop?.promoted).toBeUndefined();
    expect(stop?.failure).toMatchObject({
      kind: "language",
      code: "check.failed",
      message: "2 problem(s) in src/app.ts",
    });
  });

  it("goes on past warnings the policy does not promote, and past none", () => {
    const warnings = [problem("c.ts", "w.x", "careful")];

    expect(languageStop(context, languageOf({ warnings }), policyOf({}))).toBeUndefined();
    expect(
      languageStop(context, languageOf({ warnings }), policyOf({ language: { warnings: "warn" } })),
    ).toBeUndefined();
    expect(
      languageStop(context, languageOf(), policyOf({ language: { warnings: "error" } })),
    ).toBeUndefined();
    expect(said).toEqual([]);
  });

  it("stops with the gate exit on warnings the policy promotes, printing each as promoted", () => {
    const warnings = [problem("c.ts", "w.x", "careful"), problem("d.ts", "w.y", "careful too")];

    const stop = languageStop(
      context,
      languageOf({ warnings }),
      policyOf({ language: { warnings: "error" } }),
    );

    expect(said).toEqual(warnings.map(promotedText));
    expect(stop).toMatchObject({ failedStage: "language", promoted: true });
    expect(stop?.failure).toMatchObject({
      kind: "gate",
      code: "gate.warnings-promoted",
      message:
        "2 warning(s) of the language, an error under language: { warnings: error } in gates.yaml",
    });
  });
});
