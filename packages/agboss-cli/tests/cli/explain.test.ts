import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

/** #1325c: `agboss explain <code>` — what a rule or an error code means, and how to fix it. */

describe("agboss explain", () => {
  it("an assembly rule: what it means and before → after, from the skills' catalog", async () => {
    const call = await agboss(["explain", "graph.dead-end"]);

    expect(call.code).toBe(0);
    expect(call.stderr).toBe("");
    expect(call.stdout.split("\n")).toEqual([
      "graph.dead-end — an assembly rule: `agboss check`, `createApp` and `testWith` report it before any model call",
      "",
      "a path, case, group or side path stops before a finish",
      "",
      "Serves: S1 — A flow is well formed (Wiki → Guarantees).",
      "Grade: error.",
      "Since: 0.1.0.",
      "",
      "Layer: language (a command that fails on it exits 3).",
      "",
      "Before → after:",
      "  `.toAgent(X)` as the last call → `.toAgent(X)` `.toFinish(F)`",
      "",
    ]);
  });

  it("#1455 AC2: a rule says the guarantee it serves, its grade and the release it appeared in", async () => {
    const call = await agboss(["explain", "input.missing-on-path"]);

    expect(call.code).toBe(0);
    expect(call.stdout).toContain("Serves: S2 — Inputs are there (Wiki → Guarantees).");
    expect(call.stdout).toContain("Grade: error.");
    expect(call.stdout).toContain("Since: 0.1.0.");
  });

  it("#1455: a promoted warning, a shape rule, advice and a rule new in 0.1.2 each say so", async () => {
    const said = async (code: string) => (await agboss(["explain", code])).stdout;

    expect(await said("flow.committer-unreachable")).toContain(
      "Grade: error (a warning before 0.1.2: a guarantee rests on it).",
    );
    expect(await said("graph.not-a-node")).toContain("Serves: a rule of shape");
    expect(await said("flow.path-too-deep")).toContain("Serves: advice from the source");
    expect(await said("flow.path-too-deep")).toContain("Grade: warning.");
    expect(await said("effect.undeclared")).toContain("Since: 0.1.2.");
  });

  it("#1455: --json carries the statement; an error code has none", async () => {
    const rule = envelope(await agboss(["explain", "graph.limit-handler-uses-model", "--json"]));
    const error = envelope(await agboss(["explain", "limit.budget", "--json"]));

    expect(rule.result).toMatchObject({
      statement: { serves: "S7", severity: "error", since: "0.1.0" },
    });
    expect(error.result).not.toHaveProperty("statement");
  });

  it("#871: eval.judge-changed is registered: exit 8, what stopped and the rescore that fixes it", async () => {
    const call = await agboss(["explain", "eval.judge-changed"]);

    expect(call.code).toBe(0);
    expect(call.stdout).toContain("eval.judge-changed");
    expect(call.stdout).toContain("before the Judge Gate and any agent call");
    expect(call.stdout).toContain(
      "agboss eval rescore-baseline --from-run <run.json> --save-baseline",
    );
    const json = envelope(await agboss(["explain", "eval.judge-changed", "--json"]));
    expect(JSON.stringify(json.result)).toContain("eval-blocked");
  });

  it("takes the code as `check` prints it, in brackets", async () => {
    const call = await agboss(["explain", "[input.outdated-on-path]"]);

    expect(call.code).toBe(0);
    expect(call.stdout).toContain("input.outdated-on-path — an assembly rule");
  });

  it("an error code: the class that throws it and how to catch it", async () => {
    const call = await agboss(["explain", "limit.budget"]);

    expect(call.code).toBe(0);
    expect(call.stdout).toContain(
      "limit.budget — an error: the framework throws it while a workflow runs",
    );
    expect(call.stdout).toContain(
      "Thrown as `LimitError.Budget`: catch it with `error instanceof LimitError.Budget`, `.onError(LimitError.Budget, …)` or `switch (error.code)`.",
    );
  });

  it("lists the code of every variant of every family, and every one is explained", async () => {
    const list = envelope(await agboss(["explain", "--list", "--json"])).result as {
      readonly codes: readonly { readonly code: string }[];
    };
    const codes = list.codes.map(({ code }) => code);

    expect(codes.length).toBeGreaterThan(300);
    expect(codes).toEqual(
      expect.arrayContaining([
        "graph.dead-end",
        "limit.budget",
        "step.agent",
        "pause.closed",
        "validation.dto-invalid",
      ]),
    );
    const explained = await Promise.all(codes.map((code) => agboss(["explain", code, "--json"])));
    expect(explained.filter((call) => call.code !== 0)).toEqual([]);
  });

  it("--json: the explanation as data", async () => {
    const parsed = envelope(await agboss(["explain", "limit.budget", "--json"]));

    expect(parsed).toMatchObject({
      schema: 1,
      ok: true,
      command: "explain",
      result: { code: "limit.budget", kind: "error", thrownAs: "LimitError.Budget" },
    });
  });

  it("an unknown code: a usage error that names the nearest code", async () => {
    const call = await agboss(["explain", "graph.dead-ned"]);

    expect(call.code).toBe(2);
    expect(call.stderr).toContain(
      'no explanation for "graph.dead-ned". Did you mean "graph.dead-end"?',
    );
  });

  it("no code: a usage error", async () => {
    const call = await agboss(["explain"]);

    expect(call.code).toBe(2);
    expect(call.stderr).toContain("expected agboss explain <code>");
  });

  it("#1590 AC5: explains eval.intent-after-record, why a retroactive intent is blocked and the way out", async () => {
    const call = await agboss(["explain", "eval.intent-after-record"]);

    expect(call.code).toBe(0);
    expect(call.stdout).toContain("eval.intent-after-record");
    expect(call.stdout).toContain("signed after the record");
    expect(call.stdout).toContain("never from git");
    expect(call.stdout).toContain("sign the intent change first");
  });
});
