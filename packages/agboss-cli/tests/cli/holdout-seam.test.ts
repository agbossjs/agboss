/**
 * #1468 — the seam the eval stage of `gate run` asks the holdout through: `admit` before any model is called, `run` after the
 * visible suites passed, on a project whose suite pins a hidden set. Real `ssh-keygen` keys made for the test.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvalRunReport } from "@agboss/core/eval";
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { holdoutSeamOf, passRateOf, type HoldoutSeamAsk } from "../../src/eval/holdout-seam.js";
import { HIDDEN_CASES } from "../fixtures/cli/holdout/holdout-set.js";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/holdout/holdout.application.ts", import.meta.url)
  .pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const SUITE = "lookup-agent-eval-suite";

describe("the pass rate the gate counts", () => {
  it("is the cases that passed every run over the cases that ran", () => {
    expect(passRateOf({ cases: 5, passHatK: 3 })).toEqual({ passed: 3, total: 5 });
  });
});

/** A published set of the fixture's hidden cases, a project and the environment of a protected release. */
async function released() {
  const dir = mkdtempSync(join(tmpdir(), "agboss-holdout-seam-"));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  const keys = mkdtempSync(join(tmpdir(), "agboss-holdout-seam-keys-"));
  const key = (name: string): string => {
    execFileSync(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-q", "-f", join(keys, name), "-C", name],
      { stdio: "pipe" },
    );
    return join(keys, name);
  };
  const [alice, bob, ci] = [key("alice"), key("bob"), key("ci")];
  const store = mkdtempSync(join(tmpdir(), "agboss-holdout-seam-store-"));
  const cases = join(keys, "cases.jsonl");
  writeFileSync(cases, `${HIDDEN_CASES.map((one) => JSON.stringify(one)).join("\n")}\n`);
  await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir);
  await agboss(
    [
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${bob}.pub`,
      "--id",
      "bob",
      "--role",
      "custodian",
    ],
    dir,
  );
  await agboss(
    [
      "signers",
      "add",
      "--key",
      alice,
      "--new-key",
      `${ci}.pub`,
      "--id",
      "ci",
      "--role",
      "attester",
    ],
    dir,
  );
  const published = await agboss(
    [
      "holdout",
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      cases,
      "--key",
      bob,
      "--holdout-store",
      store,
      "--json",
    ],
    dir,
    {},
    true,
  );
  expect(published.code, published.stderr).toBe(0);
  const reference = (envelope(published).result as { holdoutReference: string }).holdoutReference;
  expect(reference).toBe(
    "holdout:sha256:8a904ea2f19db0f4c94b70077ee84406eb05a8ae2548b0b7c1b0fcc6bedaf60c",
  );
  const pin = envelope(await agboss(["signers", "pin", "--json"], dir)).result as {
    registryGenesisHash: string;
    minimumSequence: number;
    minimumHead: string;
  };
  const checkpoint = (
    envelope(
      await agboss(
        ["holdout", "verify", "--holdout-store", store, "--application", APPLICATION, "--json"],
        dir,
      ),
    ).result as { checkpoint: string }
  ).checkpoint;
  const env: NodeJS.ProcessEnv = {
    CI: "true",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF_PROTECTED: "true",
    AGBOSS_SIGNERS_ROOT: pin.registryGenesisHash,
    AGBOSS_SIGNERS_CHECKPOINT: `${String(pin.minimumSequence)}:${pin.minimumHead}`,
    AGBOSS_HOLDOUT_CHECKPOINT: checkpoint,
  };
  const context = (
    values: Record<string, string> = {},
    over: NodeJS.ProcessEnv = {},
  ): CommandContext => ({
    command: "gate run",
    values: {
      application: APPLICATION,
      project: dir,
      "attest-key": ci,
      "holdout-store": store,
      ...values,
    },
    positionals: [],
    json: false,
    io: {
      cwd: dir,
      env: { ...env, ...over },
      trustedEnv: { ...env, ...over },
      stdinIsTTY: false,
      stdout: { write: () => true },
      stderr: { write: () => true },
      registerTypeScript: false,
    },
    say: () => undefined,
    warn: () => undefined,
  });
  return { dir, context, store };
}

const visible = (passHatK: number, cases = 10) =>
  [
    { suite: SUITE, summary: { cases, passHatK }, judges: [{ provider: "p", model: "m" }] },
  ] as unknown as readonly EvalRunReport[];
const ask = (over: Partial<HoldoutSeamAsk> = {}): HoldoutSeamAsk => ({
  trigger: "release",
  isRun: true,
  ...over,
});

describe.skipIf(!hasOpenSsh)("the eval stage's holdout seam", () => {
  it("admits a protected release with a store that verifies", async () => {
    const { context } = await released();
    expect(await holdoutSeamOf().admit(context(), ask())).toBeUndefined();
  });

  it.each([
    ["a laptop", { CI: "" }, "not-protected"],
    ["a pull request", { GITHUB_EVENT_NAME: "pull_request" }, "not-protected"],
    ["an unprotected ref", { GITHUB_REF_PROTECTED: "false" }, "not-protected"],
  ])("refuses %s before a model is called", async (_what, over, reason) => {
    const { context } = await released();
    const refused = await holdoutSeamOf().admit(context({}, over), ask());
    expect(refused).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
    expect(refused?.message).toContain(reason);
  });

  it("refuses with no store and with a chain no pin holds", async () => {
    const { context, store } = await released();
    const bare = context({ "holdout-store": "" });
    expect((await holdoutSeamOf().admit(bare, ask()))?.message).toContain("no-store");
    expect(store).toBeTruthy();
    const unpinned = context({}, { AGBOSS_HOLDOUT_CHECKPOINT: "" });
    expect((await holdoutSeamOf().admit(unpinned, ask()))?.message).toContain("state-invalid");
  });

  it("asks a protected gate for a recent hidden pass, and a hidden run gives it one", async () => {
    const { context } = await released();
    const protectedAsk = ask({ trigger: "protected", isRun: false, maxAgeMs: 24 * 3600_000 });
    // no hidden run yet: stale
    const stale = await holdoutSeamOf().admit(context(), protectedAsk);
    expect(stale).toMatchObject({ code: "eval.holdout-unavailable" });
    expect(stale?.message).toContain("stale");
    // a release runs the hidden cases (every one passes: no gap)
    const seam = holdoutSeamOf(async (_context, _suite, cases) => ({
      passed: cases.length,
      total: cases.length,
    }));
    expect(await seam.run(context(), ask(), visible(10))).toBeUndefined();
    expect(await holdoutSeamOf().admit(context(), protectedAsk)).toBeUndefined();
    // a protected gate that asks for no age asks nothing of the runs
    expect(
      await holdoutSeamOf().admit(context(), ask({ trigger: "protected", isRun: false })),
    ).toBeUndefined();
  });

  it("stops the stage with eval.holdout-gap when the visible set passes more than the hidden one, and shows only the gap", async () => {
    const { context } = await released();
    const seam = holdoutSeamOf(async () => ({ passed: 1, total: 3 }));
    const failure = await seam.run(context(), ask(), visible(10));
    expect(failure).toMatchObject({ kind: "quality", code: "eval.holdout-gap" });
    expect(failure?.message).not.toContain("hidden-");
    expect(failure?.message).not.toContain("CANARY");
  });

  it("refuses to run with no hidden runner wired, and with no visible report of a pinned suite: fail closed", async () => {
    const { context } = await released();
    const bare = await holdoutSeamOf().run(context(), ask(), visible(10));
    expect(bare).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
    const seam = holdoutSeamOf(async (_c, _s, cases) => ({
      passed: cases.length,
      total: cases.length,
    }));
    const missing = await seam.run(context(), ask(), []);
    expect(missing).toMatchObject({ kind: "eval-blocked", code: "eval.holdout-unavailable" });
  });

  it("does not run the hidden cases for a gate that asks only for their age", async () => {
    const { context } = await released();
    let ran = false;
    const seam = holdoutSeamOf(async () => {
      ran = true;
      return { passed: 3, total: 3 };
    });
    expect(
      await seam.run(
        context(),
        ask({ trigger: "protected", isRun: false, maxAgeMs: 1 }),
        visible(10),
      ),
    ).toBeUndefined();
    expect(ran).toBe(false);
  });

  it("is stale for a protected gate once a newer hidden run failed, even with an older pass", async () => {
    const { context } = await released();
    const protectedAsk = ask({ trigger: "protected", isRun: false, maxAgeMs: 24 * 3600_000 });
    const pass = holdoutSeamOf(async (_c, _s, cases) => ({
      passed: cases.length,
      total: cases.length,
    }));
    expect(await pass.run(context(), ask(), visible(10))).toBeUndefined();
    expect(await holdoutSeamOf().admit(context(), protectedAsk)).toBeUndefined();
    const fail = holdoutSeamOf(async () => ({ passed: 0, total: 3 }));
    expect(await fail.run(context(), ask(), visible(10))).toMatchObject({
      code: "eval.holdout-gap",
    });
    const stale = await holdoutSeamOf().admit(context(), protectedAsk);
    expect(stale?.message).toContain("stale");
  });
});
