import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const STATEFUL = fixture("cli/stateful.application.ts");
const ALLOWED = fixture("cli/stateful-allowed.application.ts");

interface Problem {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

describe("#1460: agboss check reports state a component keeps, with no ESLint run", () => {
  it("names the field, the static, the module-level binding and where the helper writes it; exit 3", async () => {
    const call = await agboss(["check", "--json", "--application", STATEFUL], process.cwd());

    expect(call.code).toBe(3);
    const result = envelope(call).result as { checks: string[]; problems: Problem[] };
    expect(result.checks).toContain("statelessness");
    const state = result.problems.filter((one) => one.code.startsWith("state."));
    expect(state.map((one) => one.code).sort()).toEqual([
      "state.instance-field",
      "state.module-binding",
      "state.module-binding",
    ]);
    expect(state.find((one) => one.code === "state.instance-field")?.message).toBe(
      "Tally keeps state in the field `this.calls`: another instance — or this one after a restart — would not have it: keep data that outlive a step in the graph state, and caches or deduplication in a service over external storage",
    );
    expect(state.map((one) => one.message).join("\n")).toContain(
      "the module-level `remembered`, written by `remember`",
    );
    expect(state.find((one) => one.message.includes("`seen`"))?.file).toMatch(
      /stateful\.application\.ts$/,
    );
  });
});

describe("#1460 AC3: @AllowInProcessState accepts the marked component and nothing else", () => {
  it("its field, its static and the module-level state it reaches are not problems; a sibling's field still is", async () => {
    const call = await agboss(["check", "--json", "--application", ALLOWED], process.cwd());

    expect(call.code).toBe(3);
    const result = envelope(call).result as { problems: Problem[] };
    const state = result.problems.filter((one) => one.code.startsWith("state."));
    expect(state.map((one) => [one.code, one.message.split(" ")[0]])).toEqual([
      ["state.instance-field", "Counter"],
    ]);
  });
});
