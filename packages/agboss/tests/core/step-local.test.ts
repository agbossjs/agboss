import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { outsideStepLocals, StepLocal } from "../../src/core/step-local.js";

/** #1894: every async context says whom it belongs to: the step (`StepLocal`), or the whole call, listed here with its reason. */

const SRC = join(import.meta.dirname, "../../src");

/** The contexts a call from inside a step keeps, and why each must reach the pass it starts. */
const KEPT: Readonly<Record<string, string>> = {
  "app/component-scope.ts": "a pass a dry run starts would else write for real",
  "app/idempotency-scope.ts": "the transaction is still open: what it refuses stays refused",
  "eval/run/attempt-mcp.ts":
    "a pass an eval attempt starts would else call another attempt's servers",
  "eval/shadow/shadow-scope.ts": "a pass a shadow replay starts would else act for real",
  "experiments/shadow-run.ts":
    "a shadow execution marks every event and write it starts for its run",
  "flow/context/tenant-scope.ts":
    "whose data is written, named for each piece of work; a step's own frame inside it is nearer",
  "flow/runtime/outside-step.ts": "the steps that asked, known on purpose",
  "flow/runtime/remote/remote-child-signals.ts":
    "an eval attempt has signals of its own, for all it starts",
  "infrastructure/in-memory-effect-writes.ts":
    "the effect is still open: its writes wait for its commit",
  "infrastructure/sqlite/sqlite-mutex.ts":
    "the file is still held: a call would else wait for its own hold",
  "infrastructure/sqlite/sqlite-operation-rows.ts":
    "what a store operation wrote through its own steps, whoever they are for: a retry would write it again",
  "infrastructure/sqlite/sqlite-served.ts":
    "the store's own check of its operations, left where a watch starts",
  "testing/network-guard.ts": "the test's allowed hosts hold for all it starts",
  "tracing/export-scope.ts":
    "what a span export starts, its timer included, is the export's own request",
};

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts"))
  .map((file) => ({
    file: relative(SRC, join(SRC, file)).split(sep).join("/"),
    text: readFileSync(join(SRC, file), "utf8"),
  }));

describe("#1894: the contexts of a step", () => {
  it("every plain AsyncLocalStorage is listed with the reason it is kept, and no listed one is gone", () => {
    const plain = sources
      .filter(({ text }) => /new AsyncLocalStorage\b/.test(text))
      .map(({ file }) => file)
      .sort();

    expect(plain).toEqual(Object.keys(KEPT).sort());
  });

  it("work outside the step sees no StepLocal and every plain context; the step has its own again after it", () => {
    const [one, two] = [new StepLocal<string>(), new StepLocal<string>()];
    const kept = new AsyncLocalStorage<string>();
    const read = () => [one.getStore(), two.getStore(), kept.getStore()];

    const seen = kept.run("call", () =>
      one.run("step", () => two.run("step", () => [outsideStepLocals(read), read()])),
    );

    expect(seen).toEqual([
      [undefined, undefined, "call"],
      ["step", "step", "call"],
    ]);
  });

  it("work outside the step stays outside after an await", async () => {
    const local = new StepLocal<string>();

    const seen = await local.run("step", () =>
      outsideStepLocals(async () => {
        await Promise.resolve();
        return local.getStore();
      }),
    );

    expect(seen).toBeUndefined();
  });

  // before Node 24 the first `run` inside an `exit` brings the value that was left back for the rest of the work
  it("work outside the step stays outside after a context was opened and closed inside it", async () => {
    const local = new StepLocal<string>();
    const inner: (string | undefined)[] = [];

    const seen = await local.run("step", () =>
      outsideStepLocals(async () => {
        inner.push(local.run("another step", () => local.getStore()));
        inner.push(local.getStore());
        await Promise.resolve();
        return local.getStore();
      }),
    );

    expect(inner).toEqual(["another step", undefined]);
    expect(seen).toBeUndefined();
  });

  it("no context is left by `exit`, which does not hold on every supported Node", () => {
    const leaving = sources.filter(({ text }) => /(?<!process)\.exit\((?!\d|code|\))/.test(text));

    expect(leaving.map(({ file }) => file)).toEqual([]);
  });
});
