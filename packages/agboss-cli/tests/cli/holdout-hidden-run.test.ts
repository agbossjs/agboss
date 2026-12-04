/**
 * #1468 AC2: the hidden evaluation itself (`holdout-hidden-run.ts`), the part that runs inside the child process, called in this
 * process over the fixtures' scripted desk: a suite of one node and a suite of a workflow, on hidden records, and what refuses.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { passRateOfHidden, preparedOf } from "../../src/eval/holdout-hidden-run.js";

const HOLDOUT = new URL("../fixtures/cli/holdout/holdout.application.ts", import.meta.url).pathname;
const DESK = new URL("../fixtures/cli/gate-eval/gate-eval.application.ts", import.meta.url)
  .pathname;

const contextOf = (application: string, values: Record<string, string> = {}): CommandContext => ({
  command: "eval run",
  values: { application, project: join(application, ".."), ...values },
  positionals: [],
  json: false,
  io: {
    stdout: { write: () => true },
    stderr: { write: () => true },
    env: {},
    cwd: join(application, ".."),
    registerTypeScript: false,
  },
  say: () => undefined,
  warn: () => undefined,
});

const hidden = (...records: Record<string, unknown>[]) =>
  records.map((record) => ({
    name: String(record.name),
    record,
    surfaceHash: "s",
    id: `h-${String(record.name)}`,
  }));

describe("the hidden evaluation", () => {
  it("a suite of one node: the pass rate of the hidden records, and the project's own suite is not run on them", async () => {
    const context = contextOf(HOLDOUT);
    const cases = hidden(
      { name: "one", input: "first question" },
      { name: "two", input: "second question", expected: { finish: "never said" } },
    );

    const prepared = await preparedOf(context, "lookup-agent-eval-suite", cases);
    const rate = await passRateOfHidden(context, prepared);

    expect(rate.total).toBe(2);
    expect(rate.passed).toBeLessThan(2);
    expect(prepared.cassettes.every((one) => one.startsWith("/"))).toBe(true);
  });

  it("a suite of a workflow: its start runs the hidden records", async () => {
    const context = contextOf(DESK, { mode: "stability" });
    const cases = hidden({ name: "w", turns: [{ input: { text: "Where is order 7?" } }] });

    const prepared = await preparedOf(context, "steady-eval-suite", cases);

    await expect(passRateOfHidden(context, prepared)).resolves.toEqual({ passed: 1, total: 1 });
  });

  it("a run a limit cut short counts nothing: refused, never a pass rate of the cases that ran", async () => {
    const context = contextOf(DESK, { "max-tokens": "0" });
    const prepared = await preparedOf(
      context,
      "steady-eval-suite",
      hidden({ name: "w", turns: [{ input: { text: "Where is order 7?" } }] }),
    );

    await expect(passRateOfHidden(context, prepared)).rejects.toThrow("run-failed");
  });

  it("a suite the application does not have is refused with the code", async () => {
    await expect(preparedOf(contextOf(DESK), "missing-eval-suite", [])).rejects.toThrow(
      "run-failed",
    );
  });
});
