/**
 * #863: `agboss eval plan --replay-unchanged` forecasts at $0 what a run would take from the replay cache: per suite the
 * runs of a suite of one node a fresh entry stands for and the reasons the others would run live; a suite of a workflow
 * has no whole run to replay, and its judges' verdicts are known after the run. `--no-replay-cache` turns it off and the
 * plan without the flag says nothing of the cache.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const SOURCE = new URL("../fixtures/cli/affected", import.meta.url).pathname;
const FRAMEWORK_FIXTURES = new URL("../../../agboss/tests/flow/fixtures/", import.meta.url)
  .pathname;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Planned {
  readonly suite: string;
  readonly replay?: {
    readonly runs: { replayed: number; live: number };
    readonly savedUsd: number;
    readonly reasons: readonly string[];
    readonly judges: string;
  };
}

const planOf = async (...flags: string[]): Promise<readonly Planned[]> => {
  const root = mkdtempSync(join(tmpdir(), "agboss-plan-replay-"));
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
  const call = await agboss(
    ["eval", "plan", "--json", ...flags, "--application", app, "--trigger", "local"],
    root,
    {},
    true,
  );
  expect(call.code, call.stderr).toBe(0);
  return (envelope(call).result as { suites: Planned[] }).suites;
};

describe("eval plan --replay-unchanged", () => {
  it("every suite of a workflow says there is no whole run to replay and when its judges are known", async () => {
    const suites = await planOf("--replay-unchanged");

    expect(suites.length).toBeGreaterThan(0);
    for (const one of suites)
      expect(one.replay).toEqual({
        runs: { replayed: 0, live: 0 },
        savedUsd: 0,
        reasons: [],
        judges: expect.stringMatching(/^(none|known-after-the-run)$/u),
      });
  });

  it("without the flag, or with --no-replay-cache, the plan says nothing of the cache", async () => {
    for (const flags of [[], ["--replay-unchanged", "--no-replay-cache"]])
      for (const one of await planOf(...flags)) expect(one.replay).toBeUndefined();
  });
});
