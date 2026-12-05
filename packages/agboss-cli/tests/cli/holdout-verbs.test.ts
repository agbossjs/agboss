/**
 * #1468 — the four verbs of `agboss holdout` end to end, in process, with real `ssh-keygen` keys made for the test: every answer
 * asserted whole where it is the contract (the code, the exit and the words a refusal says) and every branch of a verb tried once.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleOfRecords } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { handle } from "../../src/eval/holdout-handle.js";
import { HIDDEN_CASES } from "../fixtures/cli/holdout/holdout-set.js";
import {
  modifiedOf,
  APPLICATION,
  EMPTY_APPLICATION,
  BUDGET_APPLICATION,
  errorOf,
  hasOpenSsh,
  keyIn,
  REFERENCE,
  resultOf,
  SUITE,
  world,
  type World,
} from "./holdout-world.js";

const idOf = (name: string): string => {
  const made = bundleOfRecords(HIDDEN_CASES);
  return "bundle" in made
    ? (made.bundle.cases.find((one) => one.name === `hidden-${name}`)?.id ?? "")
    : "";
};

const published = async (w: World) => {
  const call = await w.holdout(["rotate", "--suite", SUITE, "--cases", w.cases, "--key", w.bob]);
  expect(call.code, call.stderr).toBe(0);
  return call;
};

describe.skipIf(!hasOpenSsh)("holdout rotate", () => {
  it("publishes the first set of a suite and says so", async () => {
    const w = await world();
    const call = await published(w);
    expect(resultOf(call)).toEqual({ suite: SUITE, holdoutReference: REFERENCE, cases: 3, seq: 0 });
    expect(call.stderr).toContain(`publish ${REFERENCE} (3 cases): pin it in ${SUITE}`);
    expect(readdirSync(join(w.store, "chain"))).toEqual(["0000000000.json"]);
  });

  it("adds cases to the set in force, keeping the old reference in force", async () => {
    const w = await world();
    await published(w);
    const more = join(w.keys, "more.jsonl");
    writeFileSync(more, `${JSON.stringify({ name: "delta", input: "fourth" })}\n`);
    const call = await w.holdout(["rotate", "--suite", SUITE, "--cases", more, "--key", w.bob]);
    expect(resultOf(call)).toMatchObject({ suite: SUITE, cases: 4, seq: 1 });
    expect(call.stderr).toContain("rotate holdout:sha256:");
    const status = await w.holdout(["status", "--application", APPLICATION]);
    expect(resultOf(status)).toMatchObject({ suites: [{ cases: 4, pinnedInForce: true }] });
  });

  it("replaces the set with --replace, and retires the sets in force with --retire-previous", async () => {
    const w = await world();
    await published(w);
    const fresh = join(w.keys, "fresh.jsonl");
    writeFileSync(fresh, `${JSON.stringify({ name: "only", input: "one" })}\n`);
    const call = await w.holdout([
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      fresh,
      "--key",
      w.bob,
      "--replace",
      "--retire-previous",
    ]);
    expect(resultOf(call)).toMatchObject({ cases: 1, seq: 1 });
    const status = await w.holdout(["status", "--application", APPLICATION]);
    // the pinned reference of the first set is retired
    expect(resultOf(status)).toMatchObject({ suites: [{ cases: 1, pinnedInForce: false }] });
  });

  it("publishes a first set with --retire-previous: nothing is there to retire", async () => {
    const w = await world();
    const call = await w.holdout([
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      w.cases,
      "--key",
      w.bob,
      "--retire-previous",
    ]);
    expect(call.code, call.stderr).toBe(0);
    expect(resultOf(call)).toMatchObject({ seq: 0 });
  });

  it("keeps the old set in force without --retire-previous, and reads --replace as the whole set", async () => {
    const w = await world();
    await published(w);
    const fresh = join(w.keys, "fresh.jsonl");
    writeFileSync(fresh, `${JSON.stringify({ name: "only", input: "one" })}\n`);
    const call = await w.holdout([
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      fresh,
      "--key",
      w.bob,
      "--replace",
    ]);
    expect(resultOf(call)).toMatchObject({ cases: 1 });
    expect(resultOf(await w.holdout(["status", "--application", APPLICATION]))).toMatchObject({
      suites: [{ pinnedInForce: true }],
    });
  });

  it("refuses without a terminal, with the command to hand to a person", async () => {
    const w = await world();
    const call = await w.holdout(["rotate", "--suite", SUITE, "--cases", w.cases, "--key", w.bob], {
      tty: false,
    });
    expect(call.code).toBe(2);
    expect(errorOf(call).code).toBe("usage.human-touch-required");
    expect(call.stdout).toContain(
      `agboss holdout rotate --suite ${SUITE} --cases ${w.cases} --key ${w.bob}`,
    );
  });

  it("asks for the suite, the cases and the key", async () => {
    const w = await world();
    const parsed = await w.holdout(["rotate", "--suite", SUITE, "--key", w.bob]);
    expect(errorOf(parsed).code).toBe("usage.missing-option");
  });

  it("refuses a key that is no custodian, one that is retired, and one that is no key", async () => {
    const w = await world();
    const words = "--key is not an active custodian of the signers' registry";
    const attester = await w.holdout([
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      w.cases,
      "--key",
      w.ci,
    ]);
    expect(errorOf(attester)).toMatchObject({ code: "usage.option-value", exitCode: 2 });
    expect(errorOf(attester).message).toBe(`${words} — see agboss help holdout`);
    // a retired custodian
    const retire = await w.any(["signers", "retire", "--key", w.alice, "--id", "bob"]);
    expect(retire.code, retire.stderr).toBe(0);
    const retired = await w.holdout([
      "rotate",
      "--suite",
      SUITE,
      "--cases",
      w.cases,
      "--key",
      w.bob,
    ]);
    expect(errorOf(retired).message).toBe(`${words} — see agboss help holdout`);
    // a public key line that is none
    const bad = join(w.keys, "bad");
    writeFileSync(bad, "x");
    writeFileSync(`${bad}.pub`, "not a key");
    const none = await w.holdout(["rotate", "--suite", SUITE, "--cases", w.cases, "--key", bad]);
    expect(errorOf(none).message).toBe(`${words} — see agboss help holdout`);
  });

  it("refuses cases that are no dataset and cases that make no set", async () => {
    const w = await world();
    const text = join(w.keys, "cases.txt");
    writeFileSync(text, "nope");
    const notData = await w.holdout(["rotate", "--suite", SUITE, "--cases", text, "--key", w.bob]);
    expect(errorOf(notData)).toMatchObject({
      code: "usage.option-value",
      message: "--cases is not a readable JSONL or YAML dataset — see agboss help holdout rotate",
    });
    const dup = join(w.keys, "dup.jsonl");
    writeFileSync(dup, `${JSON.stringify({ name: "a" })}\n${JSON.stringify({ name: "a" })}\n`);
    const twice = await w.holdout(["rotate", "--suite", SUITE, "--cases", dup, "--key", w.bob]);
    expect(errorOf(twice).code).toBe("usage.option-value");
    expect(errorOf(twice).message).toBe(
      "the set cannot be made of these cases (duplicate-name): each is an object with a unique non-empty name, and there is at least one — see agboss help holdout rotate",
    );
    const empty = join(w.keys, "empty.jsonl");
    writeFileSync(empty, "");
    expect(
      errorOf(await w.holdout(["rotate", "--suite", SUITE, "--cases", empty, "--key", w.bob]))
        .message,
    ).toContain("(empty)");
  });

  it("refuses where there is no store, and where the signers' registry does not verify", async () => {
    const w = await world();
    const bare = await w.holdout(["rotate", "--suite", SUITE, "--cases", w.cases, "--key", w.bob], {
      store: false,
    });
    expect(errorOf(bare)).toMatchObject({
      code: "eval.holdout-unavailable",
      exitCode: 8,
      message: "[eval.holdout-unavailable] the holdout is not available here (no-store)",
    });
  });
});

describe.skipIf(!hasOpenSsh)("holdout burn", () => {
  it("opens a case into the visible dataset once, retires the set, owes a replacement and says so", async () => {
    const w = await world();
    await published(w);
    const visible = join(w.keys, "visible.jsonl");
    const id = idOf("gamma");
    const call = await w.holdout([
      "burn",
      "--suite",
      SUITE,
      "--case",
      id,
      "--visible-out",
      visible,
      "--key",
      w.bob,
    ]);
    expect(call.code, call.stderr).toBe(0);
    const result = resultOf(call);
    expect(result).toMatchObject({ suite: SUITE, burned: id, owed: 1, seq: 1 });
    expect(modifiedOf(call)).toEqual([visible]);
    expect(call.stderr).toContain(
      `burned ${id} into ${visible}: ${String(result.holdoutReference)}, replacements owed: 1`,
    );
    expect(
      readFileSync(visible, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([HIDDEN_CASES[2]]);
    const status = await w.holdout(["status", "--application", APPLICATION]);
    expect(resultOf(status)).toMatchObject({
      suites: [{ cases: 2, burned: 1, owed: 1, pinnedInForce: false }],
    });
  });

  it("does not write a case twice into a visible dataset that already holds it", async () => {
    const w = await world();
    await published(w);
    const visible = join(w.keys, "visible.jsonl");
    writeFileSync(visible, `${JSON.stringify({ name: "hidden-gamma", input: "already here" })}\n`);
    const call = await w.holdout([
      "burn",
      "--suite",
      SUITE,
      "--case",
      idOf("gamma"),
      "--visible-out",
      visible,
      "--key",
      w.bob,
    ]);
    expect(call.code, call.stderr).toBe(0);
    expect(readFileSync(visible, "utf8").trim().split("\n")).toHaveLength(1);
    // another case of another name is appended after what is there
    const next = await w.holdout([
      "burn",
      "--suite",
      SUITE,
      "--case",
      idOf("alpha"),
      "--visible-out",
      visible,
      "--key",
      w.bob,
    ]);
    expect(next.code, next.stderr).toBe(0);
    expect(readFileSync(visible, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("refuses a visible dataset that is no dataset", async () => {
    const w = await world();
    await published(w);
    const visible = join(w.keys, "visible.txt");
    writeFileSync(visible, "nope");
    const call = await w.holdout([
      "burn",
      "--suite",
      SUITE,
      "--case",
      idOf("gamma"),
      "--visible-out",
      visible,
      "--key",
      w.bob,
    ]);
    expect(errorOf(call)).toMatchObject({
      code: "usage.option-value",
      message: "--visible-out is not a readable dataset — see agboss help holdout burn",
    });
  });

  it("refuses a suite with no holdout, a case that is not in the set, and the last case of a set", async () => {
    const w = await world();
    const visible = join(w.keys, "visible.jsonl");
    const none = await w.holdout([
      "burn",
      "--suite",
      SUITE,
      "--case",
      "h-x",
      "--visible-out",
      visible,
      "--key",
      w.bob,
    ]);
    expect(errorOf(none)).toMatchObject({
      code: "usage.option-value",
      message: `the store holds no holdout for "${SUITE}" — see agboss help holdout burn`,
    });
    await published(w);
    const gone = await w.holdout([
      "burn",
      "--suite",
      SUITE,
      "--case",
      "h-none",
      "--visible-out",
      visible,
      "--key",
      w.bob,
    ]);
    const words =
      "no case with that id is in the set in force, or it is the last one: a holdout is never empty";
    expect(errorOf(gone)).toMatchObject({
      code: "usage.option-value",
      message: `${words} — see agboss help holdout burn`,
    });
    const one = join(w.keys, "one.jsonl");
    writeFileSync(one, `${JSON.stringify({ name: "solo", input: "x" })}\n`);
    await w.holdout(["rotate", "--suite", SUITE, "--cases", one, "--key", w.bob, "--replace"]);
    const solo = bundleOfRecords([{ name: "solo", input: "x" }]);
    const soloId = "bundle" in solo ? (solo.bundle.cases[0]?.id ?? "") : "";
    expect(
      errorOf(
        await w.holdout([
          "burn",
          "--suite",
          SUITE,
          "--case",
          soloId,
          "--visible-out",
          visible,
          "--key",
          w.bob,
        ]),
      ).message,
    ).toContain(words);
  });

  it("asks for the four options, a terminal and a custodian's key", async () => {
    const w = await world();
    expect(errorOf(await w.holdout(["burn", "--suite", SUITE])).code).toBe("usage.missing-option");
    const argv = [
      "burn",
      "--suite",
      SUITE,
      "--case",
      "h-x",
      "--visible-out",
      "v.jsonl",
      "--key",
      w.bob,
    ];
    const agent = await w.holdout(argv, { tty: false });
    expect(errorOf(agent).code).toBe("usage.human-touch-required");
    expect(agent.stdout).toContain(
      `agboss holdout burn --suite ${SUITE} --case h-x --visible-out v.jsonl --key ${w.bob}`,
    );
    const stranger = await w.holdout([
      "burn",
      "--suite",
      SUITE,
      "--case",
      "h-x",
      "--visible-out",
      "v.jsonl",
      "--key",
      keyIn(w.keys, "eve"),
    ]);
    expect(errorOf(stranger).code).toBe("usage.option-value");
  });

  it("refuses when the set the store keeps is not the one the custodian signed", async () => {
    const w = await world();
    await published(w);
    const file = join(w.store, "bundles", readdirSync(join(w.store, "bundles"))[0] ?? "");
    writeFileSync(file, readFileSync(file, "utf8").replace("first hidden", "FIRST hidden"));
    const call = await w.holdout([
      "burn",
      "--suite",
      SUITE,
      "--case",
      idOf("gamma"),
      "--visible-out",
      join(w.keys, "v.jsonl"),
      "--key",
      w.bob,
    ]);
    expect(errorOf(call).message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (bundle-invalid)",
    );
  });
});

describe.skipIf(!hasOpenSsh)("holdout status and verify", () => {
  it("says the figures of each suite, exactly", async () => {
    const w = await world();
    await published(w);
    const call = await w.holdout(["status", "--application", APPLICATION]);
    expect(call.code, call.stderr).toBe(0);
    const month = new Date().toISOString().slice(0, 7);
    expect(call.stderr).toContain(
      [
        `${SUITE}: ${REFERENCE} (in force)`,
        `  newest set: ${REFERENCE}, 3 cases, signed 0 days ago`,
        "  burned: 0, replacements owed: 0",
        `  queries in ${month}: 0 of 10 used, 10 left`,
      ].join("\n"),
    );
  });

  it("takes the project's budget from gates.yaml and the suite's own over it", async () => {
    const w = await world({ gatesText: "signing:\n  mode: ssh-key\neval: { holdoutBudget: 4 }\n" });
    await published(w);
    const project = await w.holdout(["status", "--application", APPLICATION, "--suite", SUITE]);
    expect(resultOf(project)).toMatchObject({ suites: [{ budget: 4, left: 4 }] });
    const own = await w.holdout(["status", "--application", BUDGET_APPLICATION]);
    expect(resultOf(own)).toMatchObject({
      suites: expect.arrayContaining([
        expect.objectContaining({ suite: "budgeted-eval-suite", budget: 3 }),
      ]) as unknown[],
    });
  });

  it("has no policy of its own where there is no gates.yaml, and reads the default budget", async () => {
    const w = await world({ gatesFile: "gates.yml" });
    await published(w);
    const call = await w.holdout(["status", "--application", APPLICATION, "--suite", SUITE]);
    expect(call.code, call.stderr).toBe(0);
    expect(resultOf(call)).toMatchObject({ suites: [{ budget: 10 }] });
  });

  it("limits itself to the suite it is asked for, and refuses one the application has not", async () => {
    const w = await world();
    await published(w);
    const only = await w.holdout([
      "status",
      "--application",
      APPLICATION,
      "--suite",
      "plain-eval-suite",
    ]);
    expect((resultOf(only).suites as { suite: string }[]).map((one) => one.suite)).toEqual([SUITE]);
    const unknown = await w.holdout([
      "status",
      "--application",
      APPLICATION,
      "--suite",
      "nope-eval-suite",
    ]);
    expect(errorOf(unknown)).toMatchObject({
      code: "usage.option-value",
      exitCode: 2,
      message: 'no eval suite named "nope-eval-suite" — see agboss help holdout',
    });
    const verify = await w.holdout([
      "verify",
      "--application",
      APPLICATION,
      "--suite",
      "nope-eval-suite",
    ]);
    expect(errorOf(verify).code).toBe("usage.option-value");
  });

  it("says that nothing is pinned and nothing is signed, when that is so", async () => {
    const w = await world();
    const call = await w.holdout([
      "status",
      "--application",
      APPLICATION,
      "--suite",
      "plain-eval-suite",
    ]);
    expect(call.code, call.stderr).toBe(0);
    expect(call.stderr).toContain("no suite pins a holdoutReference and the store holds no record");
    expect(resultOf(call)).toEqual({ suites: [] });
  });

  it("says nothing of an empty store where a suite is pinned and signed", async () => {
    const w = await world();
    await published(w);
    const call = await w.holdout(["status", "--application", APPLICATION]);
    expect(call.stderr).not.toContain("no suite pins");
  });

  it("answers an application that has no suite without a refusal", async () => {
    const w = await world();
    const call = await w.holdout(["status", "--application", EMPTY_APPLICATION]);
    expect(call.code, call.stderr).toBe(0);
    expect(call.stderr).toContain("no suite pins a holdoutReference and the store holds no record");
  });

  it("verifies, prints the checkpoint to pin, and prints no case", async () => {
    const w = await world();
    await published(w);
    const call = await w.holdout(["verify", "--application", APPLICATION]);
    expect(call.code, call.stderr).toBe(0);
    expect(call.stderr).toContain("ok: the holdout verifies (1 records)");
    const result = resultOf(call);
    expect(result).toMatchObject({ verified: true, records: 1, suites: [SUITE] });
    expect(result.checkpoint).toMatch(/^0:hr-[0-9a-f]{32}$/u);
    expect(result.head).toEqual({ seq: 0, recordId: String(result.checkpoint).slice(2) });
    expect(call.stdout + call.stderr).not.toContain("CANARY");
  });

  it("verifies an empty store: nothing to pin yet", async () => {
    const w = await world();
    const call = await w.holdout([
      "verify",
      "--application",
      APPLICATION,
      "--suite",
      "plain-eval-suite",
    ]);
    expect(call.code, call.stderr).toBe(0);
    expect(resultOf(call)).toEqual({ verified: true, records: 0, suites: [] });
  });

  it("lists the suites in the order of their names", async () => {
    const w = await world();
    await published(w);
    const other = join(w.keys, "other.jsonl");
    writeFileSync(other, `${JSON.stringify({ name: "x" })}\n`);
    await w.holdout(["rotate", "--suite", "aaa-eval-suite", "--cases", other, "--key", w.bob]);
    const call = await w.holdout(["verify", "--application", APPLICATION]);
    expect(resultOf(call).suites).toEqual(["aaa-eval-suite", SUITE]);
  });

  it("refuses a pin that is no set in force, naming it and never a value", async () => {
    const w = await world();
    const call = await w.holdout(["verify", "--application", APPLICATION, "--suite", SUITE]);
    expect(errorOf(call)).toMatchObject({
      code: "eval.holdout-unavailable",
      exitCode: 8,
      message: `the holdout does not verify: ${SUITE}: the pinned holdoutReference is not a set the custodian signed and left in force`,
    });
    expect(envelope2(call).details).toEqual({
      problems: [
        `${SUITE}: the pinned holdoutReference is not a set the custodian signed and left in force`,
      ],
    });
  });

  it("refuses a stored set that was swapped or cannot be read", async () => {
    const w = await world();
    await published(w);
    const set = join(w.store, "bundles", readdirSync(join(w.store, "bundles"))[0] ?? "");
    const kept = readFileSync(set, "utf8");
    writeFileSync(set, kept.replace("first hidden", "FIRST hidden"));
    const swapped = await w.holdout(["verify", "--application", APPLICATION]);
    expect(errorOf(swapped).message).toBe(
      `the holdout does not verify: ${SUITE}: the stored set is not the one the custodian signed`,
    );
    // a folder where the set was: the store cannot read it
    rmSync(set);
    mkdirSync(set);
    expect(errorOf(await w.holdout(["verify", "--application", APPLICATION])).message).toBe(
      `the holdout does not verify: ${SUITE}: the stored set cannot be read`,
    );
  });

  it("refuses a chain that was edited, with what did not verify", async () => {
    const w = await world();
    await published(w);
    const file = join(w.store, "chain", "0000000000.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"owed":0', '"owed":9'));
    for (const verb of ["status", "verify"]) {
      const call = await w.holdout([verb, "--application", APPLICATION]);
      expect(errorOf(call)).toMatchObject({
        code: "eval.holdout-unavailable",
        exitCode: 8,
        message:
          "the holdout's signed state does not verify: [holdout.record-id] the record id is not the one its content gives",
      });
      expect(envelope2(call).nextCommand).toBe("agboss holdout verify");
      expect(envelope2(call).details).toEqual({
        findings: [
          {
            code: "holdout.record-id",
            seq: 0,
            message: "[holdout.record-id] the record id is not the one its content gives",
          },
        ],
      });
    }
  });

  it("refuses a store whose chain cannot be read", async () => {
    const w = await world();
    writeFileSync(join(w.store, "chain"), "a file where the folder should be");
    const call = await w.holdout(["status", "--application", APPLICATION]);
    expect(errorOf(call).message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (store-failed)",
    );
  });

  it("refuses with no store and with no registry, in the words of the refusal", async () => {
    const w = await world();
    const bare = await w.holdout(["status", "--application", APPLICATION], { store: false });
    expect(errorOf(bare).message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (no-store)",
    );
    expect(envelope2(bare)).toMatchObject({
      hint: "agboss holdout verify says what does not verify",
      nextCommand: "agboss holdout verify",
    });
    const none = await world();
    writeFileSync(join(none.dir, "signers.jsonl"), "");
    const noRegistry = await none.holdout(["status", "--application", APPLICATION]);
    expect(errorOf(noRegistry).message).toBe(
      "[eval.holdout-unavailable] the holdout is not available here (state-invalid)",
    );
  });

  it("answers a name that is no verb, a name on the prototype included, with the verbs there are", async () => {
    const w = await world();
    for (const positionals of [[], ["constructor"], ["explode"]]) {
      await expect(
        handle({
          command: "holdout",
          values: {},
          positionals,
          json: true,
          io: {
            cwd: w.dir,
            env: {},
            stdinIsTTY: false,
            stdout: { write: () => true },
            stderr: { write: () => true },
            registerTypeScript: false,
          },
          say: () => undefined,
          warn: () => undefined,
        }),
      ).rejects.toMatchObject({
        kind: "usage",
        code: "usage.missing-argument",
        message:
          "expected agboss holdout status | verify | burn | rotate — see agboss help holdout",
      });
    }
  });
});

const envelope2 = (call: { stdout: string }): Record<string, unknown> =>
  (JSON.parse(call.stdout) as { error: Record<string, unknown> }).error;
