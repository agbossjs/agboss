/**
 * #1468 AC2: the hidden evaluation itself (`holdout-hidden-run.ts`), the part that runs inside the child process, called in this
 * process over the fixtures' scripted desk: a suite of one node and a suite of a workflow, on hidden records, and what refuses.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { passRateOfHidden, preparedOf } from "../../src/eval/holdout-hidden-run.js";

const closed = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/eval/run-shared.js", async (original) => {
  const real = await original<typeof import("../../src/eval/run-shared.js")>();
  return {
    ...real,
    buildOf: async (...args: Parameters<typeof real.buildOf>) => {
      const one = await real.buildOf(...args);
      const close = one.app.close.bind(one.app);
      one.app.close = async () => {
        closed.count += 1;
        await close();
      };
      return one;
    },
  };
});

const HOLDOUT = new URL("../fixtures/cli/holdout/holdout.application.ts", import.meta.url).pathname;
const CASSETTES = new URL(
  "../fixtures/cli/holdout-cassette/holdout-cassette.application.ts",
  import.meta.url,
).pathname;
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

  it("a node suite a limit cut short counts nothing either", async () => {
    const context = contextOf(HOLDOUT, { "max-tokens": "0" });
    const prepared = await preparedOf(
      context,
      "lookup-agent-eval-suite",
      hidden({ name: "n", input: "q" }),
    );

    await expect(passRateOfHidden(context, prepared)).rejects.toThrow("run-failed");
  });

  it("the project's own .env is not read: it is a file the change under review writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-hidden-env-"));
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, ".env"), "HIDDEN_RUN_ENV_CANARY=1\n");
    const context = contextOf(join(dir, "app.ts"));
    writeFileSync(join(dir, "app.ts"), "export class NotAnApplication {}\n");

    await expect(preparedOf(context, "any-eval-suite", [])).rejects.toThrow();

    expect(context.io.env).not.toHaveProperty("HIDDEN_RUN_ENV_CANARY");
  });

  it("watches where the suite's cassettes are: the folders its model and tool cassettes name, the default one beside the suite", async () => {
    const named = await preparedOf(contextOf(CASSETTES), "lookup-agent-eval-suite", []);
    const plain = await preparedOf(contextOf(HOLDOUT), "lookup-agent-eval-suite", []);

    expect(named.cassettes).toEqual(
      [
        join(CASSETTES, "..", "eval-suites", "models"),
        join(CASSETTES, "..", "eval-suites", "tools"),
      ].map((one) => join(one)),
    );
    expect(plain.cassettes).toEqual([join(HOLDOUT, "..", "eval-suites", "__snapshots__")]);
  });

  it("closes the application it built, whether the run gave a rate or was cut short", async () => {
    closed.count = 0;
    const cases = hidden({ name: "w", turns: [{ input: { text: "Where is order 7?" } }] });
    const prepared = await preparedOf(contextOf(DESK), "steady-eval-suite", cases);

    await passRateOfHidden(contextOf(DESK), prepared);
    expect(closed.count).toBe(1);
    await expect(
      passRateOfHidden(contextOf(DESK, { "max-tokens": "0" }), prepared),
    ).rejects.toThrow("run-failed");

    expect(closed.count).toBe(2);
  });
});
