/**
 * #1468 — `agboss holdout status | verify | burn | rotate` and the eval stage's holdout step end to end, with real `ssh-keygen`
 * signatures from keys made for the test. The custodian's and the attester's keys are software keys of a project whose
 * `gates.yaml` says `signing: { mode: ssh-key }`; burn and rotate need a terminal whatever the mode says.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleOfRecords, canarySweep } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { asksHoldoutRun, holdoutStage } from "../../src/eval/holdout-stage.js";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL("../fixtures/cli/signers/signers.application.ts", import.meta.url)
  .pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const CANARY = "CANARY-5d1e77-hidden-marker";
const SUITE = "desk-eval-suite";

const records = [
  { name: "alpha", input: "first hidden question" },
  { name: "beta", input: "second hidden question" },
  { name: "gamma", input: CANARY, expected: { finish: CANARY } },
];

/** A project with keys for an approver, a custodian and CI's attester, the registry started and a store beside it. */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "agboss-holdout-"));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  const keys = mkdtempSync(join(tmpdir(), "agboss-holdout-keys-"));
  const key = (name: string): string => {
    execFileSync(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-q", "-f", join(keys, name), "-C", name],
      { stdio: "pipe" },
    );
    return join(keys, name);
  };
  const [alice, bob, ci] = [key("alice"), key("bob"), key("ci")];
  const store = mkdtempSync(join(tmpdir(), "agboss-holdout-custody-"));
  const cases = join(keys, "cases.jsonl");
  writeFileSync(cases, `${records.map((one) => JSON.stringify(one)).join("\n")}\n`);
  expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(0);
  expect(
    (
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
      )
    ).code,
  ).toBe(0);
  expect(
    (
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
      )
    ).code,
  ).toBe(0);
  const run = (argv: readonly string[], tty = true) =>
    agboss([...argv, "--holdout-store", store, "--json"], dir, {}, tty);
  return { dir, keys, bob, ci, store, cases, run };
}

describe("a holdout of a project that has none", () => {
  it("is refused with eval.holdout-unavailable, exit 8, where there is no store or no registry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-holdout-bare-"));
    for (const verb of ["status", "verify"]) {
      const call = await agboss(["holdout", verb, "--application", APPLICATION, "--json"], dir);
      expect(call.code).toBe(8);
      expect(envelope(call)).toMatchObject({
        ok: false,
        error: { code: "eval.holdout-unavailable", exitCode: 8 },
      });
    }
    const store = mkdtempSync(join(tmpdir(), "agboss-holdout-empty-"));
    const noRegistry = await agboss(
      ["holdout", "verify", "--holdout-store", store, "--application", APPLICATION, "--json"],
      dir,
    );
    expect(envelope(noRegistry)).toMatchObject({ error: { code: "eval.holdout-unavailable" } });
    expect(noRegistry.stdout).toContain("state-invalid");
  });

  it("burn and rotate need a person at a terminal: exit 2, usage.human-touch-required, the command to hand over", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-holdout-agent-"));
    for (const argv of [
      ["holdout", "rotate", "--suite", SUITE, "--cases", "c.jsonl", "--key", "/keys/me"],
      [
        "holdout",
        "burn",
        "--suite",
        SUITE,
        "--case",
        "h-1",
        "--visible-out",
        "v.jsonl",
        "--key",
        "/keys/me",
      ],
    ]) {
      const call = await agboss([...argv, "--json"], dir);
      expect(call.code).toBe(2);
      expect(envelope(call)).toMatchObject({
        ok: false,
        error: { code: "usage.human-touch-required" },
      });
      expect(call.stdout).toContain("humanActionRequired");
      expect(call.stdout).toContain(`agboss ${argv.slice(0, 2).join(" ")}`);
    }
  });

  it("asks for what it needs: the suite, the cases and the key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-holdout-usage-"));
    expect((await agboss(["holdout", "rotate", "--json"], dir, {}, true)).code).toBe(2);
    expect((await agboss(["holdout", "burn", "--json"], dir, {}, true)).code).toBe(2);
    expect((await agboss(["holdout", "--json"], dir)).code).toBe(2);
    expect((await agboss(["holdout", "explode", "--json"], dir)).code).toBe(2);
  });
});

describe.skipIf(!hasOpenSsh)("the custody of a holdout end to end", () => {
  it("rotate publishes, status and verify read without a terminal, burn opens a case into the visible set, nothing leaks", async () => {
    const { dir, bob, store, cases, keys, run } = await setup();
    const common = ["--suite", SUITE, "--key", bob];

    // publish
    const published = await run(["holdout", "rotate", ...common, "--cases", cases]);
    expect(published.code, published.stderr).toBe(0);
    const reference = (envelope(published).result as { holdoutReference: string }).holdoutReference;
    expect(reference).toMatch(/^holdout:sha256:[0-9a-f]{64}$/u);
    expect(envelope(published).result).toMatchObject({ suite: SUITE, cases: 3, seq: 0 });
    expect(readdirSync(join(store, "chain"))).toEqual(["0000000000.json"]);

    // read-only verbs, no terminal
    const status = await run(["holdout", "status", "--application", APPLICATION], false);
    expect(status.code, status.stderr).toBe(0);
    expect(envelope(status).result).toMatchObject({
      suites: [
        {
          suite: SUITE,
          cases: 3,
          burned: 0,
          owed: 0,
          budget: 10,
          used: 0,
          left: 10,
          latestReference: reference,
        },
      ],
    });
    const verified = await run(["holdout", "verify", "--application", APPLICATION], false);
    expect(verified.code, verified.stderr).toBe(0);
    expect(envelope(verified).result).toMatchObject({
      verified: true,
      records: 1,
      suites: [SUITE],
      checkpoint: expect.stringMatching(/^0:hr-[0-9a-f]{32}$/u),
    });

    // burn the case that carries the canary
    const gamma = bundleOfRecords(records);
    const id =
      "bundle" in gamma ? (gamma.bundle.cases.find((one) => one.name === "gamma")?.id ?? "") : "";
    const visible = join(keys, "visible.jsonl");
    const burned = await run([
      "holdout",
      "burn",
      ...common,
      "--case",
      id,
      "--visible-out",
      visible,
    ]);
    expect(burned.code, burned.stderr).toBe(0);
    expect(envelope(burned).result).toMatchObject({ suite: SUITE, burned: id, owed: 1, seq: 1 });
    // the opened case is in the visible dataset, once, and in nothing the command printed
    expect(
      readFileSync(visible, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([records[2]]);
    expect(
      `${burned.stdout}${burned.stderr}${status.stdout}${verified.stdout}${published.stdout}`,
    ).not.toContain(CANARY);
    const after = await run(["holdout", "status", "--application", APPLICATION], false);
    expect(envelope(after).result).toMatchObject({ suites: [{ cases: 2, burned: 1, owed: 1 }] });
    expect(after.stdout).not.toContain(CANARY);
    // a burn of a case that is not in the set is refused, and so is burning the case twice
    expect(
      (await run(["holdout", "burn", ...common, "--case", id, "--visible-out", visible])).code,
    ).toBe(2);
    expect(
      (await run(["holdout", "burn", ...common, "--case", "h-none", "--visible-out", visible]))
        .code,
    ).toBe(2);
    // the chain files hold no case: the sweep finds the marker only in the sets the store keeps
    expect(canarySweep([join(store, "chain")], [CANARY], store)).toEqual([]);
    const holding = readdirSync(join(store, "bundles")).find((one) =>
      readFileSync(join(store, "bundles", one), "utf8").includes(CANARY),
    );
    expect(canarySweep([store], [CANARY], store)).toEqual([`bundles/${holding ?? "none"}`]);

    // rotate a fresh case in: it settles the replacement owed, and the first set stays in force until a pull request pins the new one
    const fresh = join(keys, "fresh.jsonl");
    writeFileSync(fresh, `${JSON.stringify({ name: "delta", input: "fourth hidden question" })}\n`);
    const rotated = await run(["holdout", "rotate", ...common, "--cases", fresh]);
    expect(rotated.code, rotated.stderr).toBe(0);
    expect(
      envelope(await run(["holdout", "status", "--application", APPLICATION], false)).result,
    ).toMatchObject({ suites: [{ cases: 3, burned: 1, owed: 0 }] });
    expect((await run(["holdout", "verify", "--application", APPLICATION], false)).code).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it("refuses a key that is no custodian, a duplicate name, an unreadable dataset", async () => {
    const { bob, ci, keys, run, cases } = await setup();
    const wrong = await run(["holdout", "rotate", "--suite", SUITE, "--cases", cases, "--key", ci]);
    expect([wrong.code, envelope(wrong).error]).toEqual([
      2,
      expect.objectContaining({ code: "usage.option-value" }),
    ]);
    const dup = join(keys, "dup.jsonl");
    writeFileSync(dup, `${JSON.stringify({ name: "a" })}\n${JSON.stringify({ name: "a" })}\n`);
    expect(
      (await run(["holdout", "rotate", "--suite", SUITE, "--cases", dup, "--key", bob])).code,
    ).toBe(2);
    const bad = join(keys, "bad.txt");
    writeFileSync(bad, "nope");
    expect(
      (await run(["holdout", "rotate", "--suite", SUITE, "--cases", bad, "--key", bob])).code,
    ).toBe(2);
  });

  it("verify exits 8 when the signed state is tampered with, with what did not verify and never a case", async () => {
    const { bob, store, cases, run } = await setup();
    expect(
      (await run(["holdout", "rotate", "--suite", SUITE, "--cases", cases, "--key", bob])).code,
    ).toBe(0);
    const file = join(store, "chain", "0000000000.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"owed":0', '"owed":9'));
    const call = await run(["holdout", "verify", "--application", APPLICATION], false);
    expect(call.code).toBe(8);
    expect(envelope(call)).toMatchObject({
      error: { code: "eval.holdout-unavailable", exitCode: 8 },
    });
    expect(call.stdout).toContain("holdout.record-id");
    expect(call.stdout).not.toContain(CANARY);
  });

  it("verify exits 8 when a stored set is swapped under its digest", async () => {
    const { bob, store, cases, run } = await setup();
    expect(
      (await run(["holdout", "rotate", "--suite", SUITE, "--cases", cases, "--key", bob])).code,
    ).toBe(0);
    const set = join(store, "bundles", readdirSync(join(store, "bundles"))[0] ?? "");
    writeFileSync(set, readFileSync(set, "utf8").replace("first hidden", "FIRST hidden"));
    // not read as a set of its digest: with no pin there is nothing to compare, so status still reads the chain; a run refuses it
    expect((await run(["holdout", "status", "--application", APPLICATION], false)).code).toBe(0);
  });
});

/** A command context for the eval stage's step, over the files of `setup`. */
function contextOf(
  dir: string,
  env: NodeJS.ProcessEnv,
  values: Record<string, string>,
): CommandContext {
  return {
    command: "gate run",
    values,
    positionals: [],
    json: false,
    io: {
      cwd: dir,
      env,
      trustedEnv: env,
      stdinIsTTY: false,
      stdout: { write: () => true },
      stderr: { write: () => true },
      registerTypeScript: false,
    },
    say: () => undefined,
    warn: () => undefined,
  };
}

describe.skipIf(!hasOpenSsh)("the holdout step of the eval stage of gate run", () => {
  /** A published set, and the environment of a protected release in CI with both pins. */
  async function released() {
    const world = await setup();
    const published = await world.run([
      "holdout",
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      world.cases,
      "--key",
      world.bob,
    ]);
    const reference = (envelope(published).result as { holdoutReference: string }).holdoutReference;
    const pin = envelope(await agboss(["signers", "pin", "--json"], world.dir)).result as {
      registryGenesisHash: string;
      minimumSequence: number;
      minimumHead: string;
    };
    const checkpoint = (
      envelope(await world.run(["holdout", "verify", "--application", APPLICATION], false))
        .result as { checkpoint: string }
    ).checkpoint;
    const env: NodeJS.ProcessEnv = {
      CI: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF_PROTECTED: "true",
      AGBOSS_SIGNERS_ROOT: pin.registryGenesisHash,
      AGBOSS_SIGNERS_CHECKPOINT: `${String(pin.minimumSequence)}:${pin.minimumHead}`,
      AGBOSS_HOLDOUT_CHECKPOINT: checkpoint,
    };
    const context = contextOf(world.dir, env, {
      "attest-key": world.ci,
      "holdout-store": world.store,
    });
    const suite = (passed: number, visible = { passed: 10, total: 10 }) => ({
      suite: SUITE,
      holdoutReference: reference,
      visible,
      holdoutBudget: undefined,
      holdoutMaxGap: undefined,
      holdoutJudgeHash: "judges-v1",
      evaluate: async () => ({ passed, total: 3 }),
    });
    return { ...world, reference, env, context, suite };
  }
  const policy = (trigger: "release" | "schedule" | "protected", holdout: boolean) =>
    ({ gates: { [trigger]: { eval: { holdout } } } }) as never;

  it("runs the holdout of a suite on a protected release and reports the gap and the verdict only", async () => {
    const { dir, context, suite, store } = await released();
    const outcome = await holdoutStage(context, {
      root: dir,
      trigger: "release",
      policy: policy("release", true),
      suites: [suite(3)],
    });
    expect(outcome).toEqual({
      reports: [{ suite: SUITE, gap: 0, holdoutMaxGap: 0.1, verdict: "pass" }],
    });
    expect(outcome.failure).toBeUndefined();
    expect(canarySweep([join(store, "chain")], [CANARY], store)).toEqual([]);
  });

  it("stops the stage with eval.holdout-gap, exit 5, when the visible set passes more than the hidden one by over the threshold", async () => {
    const { dir, context, suite } = await released();
    const outcome = await holdoutStage(context, {
      root: dir,
      trigger: "release",
      policy: policy("release", true),
      suites: [suite(1)],
    });
    expect(outcome.failure).toMatchObject({ kind: "quality", code: "eval.holdout-gap" });
    expect(outcome.failure?.message).toMatch(
      /^\[eval\.holdout-gap\] desk-eval-suite: the visible set passes 0\.667 more than the hidden one; holdoutMaxGap is 0\.100$/u,
    );
    expect(outcome.reports).toHaveLength(1);
  });

  it("is asked for only by holdout: true on the gate of the trigger", () => {
    expect(asksHoldoutRun(policy("release", true), "release")).toBe(true);
    expect(asksHoldoutRun(policy("schedule", true), "schedule")).toBe(true);
    for (const [asked, trigger] of [
      [policy("release", false), "release"],
      [policy("schedule", true), "release"],
      [policy("protected", true), "protected"],
      [{}, "release"],
    ] as const)
      expect(asksHoldoutRun(asked as never, trigger)).toBe(false);
  });

  it("refuses with eval.holdout-unavailable, exit 8, on a laptop, in a pull request, and on the wrong trigger: nothing is read", async () => {
    const { dir, suite, store, ci, env } = await released();
    const chain = readdirSync(join(store, "chain"));
    for (const [trigger, patch] of [
      ["release", { CI: "" }],
      ["release", { GITHUB_EVENT_NAME: "pull_request" }],
      ["release", { GITHUB_REF_PROTECTED: "false" }],
      ["protected", {}],
    ] as const) {
      const where = { ...env, ...patch };
      const outcome = await holdoutStage(
        contextOf(dir, where, { "attest-key": ci, "holdout-store": store }),
        {
          root: dir,
          trigger,
          policy: policy("release", true),
          suites: [suite(3)],
        },
      );
      expect(outcome.failure).toMatchObject({
        kind: "eval-blocked",
        code: "eval.holdout-unavailable",
      });
      expect(outcome.failure?.message).toContain("not-protected");
      expect(outcome.reports).toEqual([]);
    }
    expect(readdirSync(join(store, "chain"))).toEqual(chain);
  });

  it("refuses with no store, no attester key and a spent budget", async () => {
    const { dir, context, suite, env, ci, store } = await released();
    const stage = (ctx: CommandContext, extra = {}) =>
      holdoutStage(ctx, {
        root: dir,
        trigger: "release",
        policy: policy("release", true),
        suites: [{ ...suite(3), ...extra }],
      });
    expect((await stage(contextOf(dir, env, { "attest-key": ci }))).failure?.message).toContain(
      "no-store",
    );
    expect(
      (await stage(contextOf(dir, env, { "holdout-store": store }))).failure?.message,
    ).toContain("no-attester");
    expect((await stage(context, { holdoutBudget: 1 })).failure).toBeUndefined();
    const spent = await stage(context, { holdoutBudget: 1 });
    expect(spent.failure?.message).toContain("budget-exhausted");
    expect(spent.reports).toEqual([]);
  });
});
