/**
 * #1449 end to end, with real `ssh-keygen` signatures from keys made for the test: a change of what is right is
 * signed only under an approved intent change that covers the case, never as a `structural` one, never over an
 * invariant; the gate finds what a hand-made ledger line gets past the command; mining writes drafts that no
 * signature approves. The suite of `v1` and the suite of `v2` are one suite whose cases expect another order.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_NAMESPACE,
  batchPayloadOf,
  ChangeKind,
  genesisHashOf,
  lineOfBatch,
  publicKeyOfLine,
  textToSign,
  type VerifiedRecord,
} from "@agboss/core/internal";
import { signWithSshKeygen } from "../../src/eval/ssh-sign.js";
import { agboss, envelope, type AgbossCall } from "./agboss.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

const app = (version: "v1" | "v2"): string =>
  new URL(`../fixtures/cli/intent/${version}/intent.application.ts`, import.meta.url).pathname;
const hasOpenSsh = spawnSync("ssh-keygen", ["-?"]).error === undefined;
const SUITE = "intent-eval-suite";
const LOOKS = `case:${SUITE}/looks-up`;
const GUARD = `case:${SUITE}/guard`;
const INTENT = "lookup-workflow/order-8";
const INTENT_FILE = ["eval-suites", "intent-changes", "lookup-workflow", "order-8.intent.yaml"];

const intentText = (cohorts: string, extra = ""): string => `id: order-8
workflow: lookup-workflow
statement: customers asking about order 7 now get order 8 looked up
scope:
  cohorts: [${cohorts}]
${extra}`;

function project() {
  const dir = mkdtempSync(join(tmpdir(), "agboss-intent-"));
  writeFileSync(join(dir, "gates.yaml"), "signing:\n  mode: ssh-key\n");
  writeProjectTsconfig(dir);
  const keys = mkdtempSync(join(tmpdir(), "agboss-intent-keys-"));
  const key = (name: string): string => {
    execFileSync(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-q", "-f", join(keys, name), "-C", name],
      { stdio: "pipe" },
    );
    return join(keys, name);
  };
  const writeIntent = (text: string): void => {
    mkdirSync(join(dir, ...INTENT_FILE.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...INTENT_FILE), text);
  };
  const ledger = (): Record<string, unknown>[] =>
    readFileSync(join(dir, "eval", "approvals.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const entriesOf = (): Record<string, unknown>[] =>
    ledger().flatMap((batch) => batch.entries as Record<string, unknown>[]);
  const run = (version: "v1" | "v2", ...argv: string[]) =>
    agboss([...argv, "--application", app(version), "--project", dir, "--json"], dir);
  return { dir, key, writeIntent, ledger, entriesOf, run };
}

type Run = (version: "v1" | "v2", ...argv: string[]) => Promise<AgbossCall>;

/**
 * A person signs the version's surface of a case as `structural` over the record it replaces (misled by a label, or by a
 * command that is not this one): the ledger line is as valid as every other one, its signature is real.
 */
async function signAsStructural(
  dir: string,
  key: string,
  run: Run,
  version: "v1" | "v2",
  itemId: string,
  cohorts: readonly string[],
): Promise<void> {
  const shown = envelope(await run(version, "eval", "surfaces", "--suite", SUITE)).result as {
    surfaces: { itemId: string; hash: string; parts: Record<string, string> }[];
  };
  const surface = shown.surfaces.find((one) => one.itemId === itemId);
  const head = readFileSync(join(dir, "eval", "approvals.jsonl"), "utf8")
    .trim()
    .split("\n")
    .flatMap(
      (line) => (JSON.parse(line) as { entries: { itemId: string; recordId: string }[] }).entries,
    )
    .filter((entry) => entry.itemId === itemId)
    .at(-1);
  const registry = readFileSync(join(dir, "signers.jsonl"), "utf8").trim().split("\n")[0] ?? "{}";
  const genesis = JSON.parse(registry) as { signer: { publicKey: string } };
  const payload = batchPayloadOf(
    genesisHashOf(JSON.parse(registry) as never),
    publicKeyOfLine(genesis.signer.publicKey)?.fingerprint ?? "",
    new Date().toISOString(),
    [
      {
        itemId,
        itemKind: "case",
        surfaceHash: surface?.hash ?? "",
        parts: surface?.parts ?? {},
        previous: [{ entry: { recordId: head?.recordId ?? "" } } as VerifiedRecord],
        changeKind: ChangeKind.Structural,
        reason: "migrate DTO",
        cohorts,
      },
    ],
  );
  const signature = signWithSshKeygen(key, APPROVAL_NAMESPACE, textToSign(payload), {});
  appendFileSync(join(dir, "eval", "approvals.jsonl"), `${lineOfBatch(payload, signature)}\n`);
}

const codeOf = (call: AgbossCall): unknown =>
  (envelope(call).error as { code?: string } | undefined)?.code;

describe.skipIf(!hasOpenSsh)(
  "a change of what is right is signed under an approved intent change (#1449)",
  () => {
    it("v1 is approved; v2 rewrites what the cases expect: --kind cannot stand in for an intent change, a draft is no ground, a signed one that covers the case is, an invariant is never covered", async () => {
      const { dir, key, writeIntent, entriesOf, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      expect((await run("v1", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );

      // v2: both cases changed what they expect
      const review = envelope(await run("v2", "eval", "review", "--list")).result as {
        states: Record<string, number>;
      };
      expect(review.states.stale).toBe(2);

      // an agent's label: structural (a migration with a reason) is not a way around the intent change
      const labelled = await run(
        "v2",
        "eval",
        "approve",
        "--key",
        alice,
        "--item",
        LOOKS,
        "--kind",
        "structural",
        "--reason",
        "migrate DTO",
      );
      expect([labelled.code, codeOf(labelled)]).toEqual([2, "eval.intent-required"]);
      expect(labelled.stderr + labelled.stdout).toContain("tools");
      const calibrated = await run(
        "v2",
        "eval",
        "approve",
        "--key",
        alice,
        "--item",
        LOOKS,
        "--kind",
        "calibration",
      );
      expect(codeOf(calibrated)).toBe("eval.intent-required");

      // an intent change that is not there, then one that is only a file
      const missing = await run(
        "v2",
        "eval",
        "approve",
        "--key",
        alice,
        "--item",
        LOOKS,
        "--intent",
        INTENT,
      );
      expect([missing.code, codeOf(missing)]).toEqual([2, "usage.option-value"]);
      writeIntent(intentText("region:eu"));
      const draft = await run(
        "v2",
        "eval",
        "approve",
        "--key",
        alice,
        "--item",
        LOOKS,
        "--intent",
        INTENT,
      );
      expect([draft.code, codeOf(draft)]).toEqual([2, "eval.intent-not-approved"]);

      // an intent change with no cohort, or one that names an invariant, is not signed
      writeIntent(intentText(""));
      expect(
        codeOf(
          await run("v2", "eval", "approve", "--key", alice, "--item", `intent-change:${INTENT}`),
        ),
      ).toBe("eval.intent-scope");
      writeIntent(intentText("invariant:true"));
      expect(
        codeOf(
          await run("v2", "eval", "approve", "--key", alice, "--item", `intent-change:${INTENT}`),
        ),
      ).toBe("eval.intent-scope");
      // one for another cohort is signed, and does not cover the case
      writeIntent(intentText("region:us"));
      expect(
        (await run("v2", "eval", "approve", "--key", alice, "--item", `intent-change:${INTENT}`))
          .code,
      ).toBe(0);
      const outside = await run(
        "v2",
        "eval",
        "approve",
        "--key",
        alice,
        "--item",
        LOOKS,
        "--intent",
        INTENT,
      );
      expect([outside.code, codeOf(outside)]).toEqual([2, "eval.intent-scope"]);
    }, 240_000);

    it("#1589 AC1 AC2 AC5: an intent change covers only the nodes and the cases it names; its blast radius is returned", async () => {
      const { dir, key, writeIntent, entriesOf, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      expect((await run("v1", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );
      // the nodes of a workflow suite are the executable ones its start reaches, recorded on a case and on the suite's policy
      const first = entriesOf();
      expect(first.find((one) => one.itemId === LOOKS)).toMatchObject({ nodes: ["lookup-agent"] });
      expect(first.find((one) => one.itemId === `suite-policy:${SUITE}`)).toMatchObject({
        nodes: ["lookup-agent"],
      });
      const intentOf = (id: string, scope: string): string =>
        `id: ${id}\nworkflow: lookup-workflow\nstatement: orders moved\nscope:\n  cohorts: [region:eu]\n${scope}`;
      const file = (id: string): string =>
        join(dir, "eval-suites", "intent-changes", "lookup-workflow", `${id}.intent.yaml`);
      const sign = async (id: string, scope: string) => {
        mkdirSync(join(dir, "eval-suites", "intent-changes", "lookup-workflow"), {
          recursive: true,
        });
        writeFileSync(file(id), intentOf(id, scope));
        return run(
          "v2",
          "eval",
          "approve",
          "--key",
          alice,
          "--item",
          `intent-change:lookup-workflow/${id}`,
        );
      };
      const rewrite = (id: string) =>
        run(
          "v2",
          "eval",
          "approve",
          "--key",
          alice,
          "--item",
          LOOKS,
          "--intent",
          `lookup-workflow/${id}`,
          "--reason",
          "r",
        );
      const messageOf = (call: AgbossCall): string =>
        String((envelope(call).error as { message?: string } | undefined)?.message);

      // another node: signed, but it covers the case of this node in no way
      const node = await sign("other-node", "  nodes: [shipping-agent]\n");
      expect(node.code).toBe(0);
      const refusedNode = await rewrite("other-node");
      expect([refusedNode.code, codeOf(refusedNode)]).toEqual([2, "eval.intent-scope"]);
      expect(messageOf(refusedNode)).toContain("shipping-agent");
      expect(messageOf(refusedNode)).toContain("lookup-agent");

      // another case of the suite: the neighbour of the case it names
      const neighbour = await sign("one-case", `  cases: [${SUITE}/guard-neighbour]\n`);
      expect(neighbour.code).toBe(0);
      const refusedCase = await rewrite("one-case");
      expect([refusedCase.code, codeOf(refusedCase)]).toEqual([2, "eval.intent-scope"]);
      expect(messageOf(refusedCase)).toContain(`case:${SUITE}/looks-up`);

      // the node and the case it names: its blast radius is said before the key is touched and returned
      const good = await sign(
        "good",
        `  nodes: [lookup-agent]\n  cases: [case:${SUITE}/looks-up]\n`,
      );
      expect(good.code).toBe(0);
      expect(
        (envelope(good).result as { intentBlastRadius: Record<string, unknown>[] })
          .intentBlastRadius,
      ).toEqual([
        {
          itemId: "intent-change:lookup-workflow/good",
          workflow: "lookup-workflow",
          cohorts: ["region:eu"],
          nodes: ["lookup-agent"],
          cases: [LOOKS],
          matchedCaseIds: [LOOKS],
        },
      ]);
      const signed = await rewrite("good");
      expect(signed.code).toBe(0);
      expect(entriesOf().at(-1)).toMatchObject({ itemId: LOOKS, changeKind: "semantic" });
    }, 240_000);

    it("a signed intent change that covers the case signs the rewrite as semantic and records the cohorts; the invariant case is refused; the gate holds a hand-made structural line", async () => {
      const { dir, key, writeIntent, entriesOf, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      expect((await run("v1", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );
      // approvals record the cohorts a case is in and whether it guards an invariant: the base an intent change is checked against
      const first = entriesOf().filter((one) => one.itemId === LOOKS || one.itemId === GUARD);
      expect(first.find((one) => one.itemId === LOOKS)).toMatchObject({
        cohorts: ["*", "region:eu"],
      });
      expect(first.find((one) => one.itemId === GUARD)).toMatchObject({
        isInvariant: true,
        cohorts: ["*", "invariant:true"],
      });

      writeIntent(
        intentText(
          "region:eu",
          "evidence:\n  - mineRunId: mine-1\n    clusterId: lookup/route\n    executionIds: [e1]\n    summary: 5 corrections\n",
        ),
      );
      expect(
        (await run("v2", "eval", "approve", "--key", alice, "--item", `intent-change:${INTENT}`))
          .code,
      ).toBe(0);
      // the intent change cannot be edited after it is signed: the edit is stale, and the case cannot be signed under it
      const intentFile = join(dir, ...INTENT_FILE);
      const signedText = readFileSync(intentFile, "utf8");
      writeFileSync(intentFile, signedText.replace("region:eu", 'region:eu, "*"'));
      expect(
        codeOf(
          await run("v2", "eval", "approve", "--key", alice, "--item", LOOKS, "--intent", INTENT),
        ),
      ).toBe("eval.intent-not-approved");
      writeFileSync(intentFile, signedText);

      // the invariant is never rewritten under an intent change, even a signed one for the whole suite's cohort
      const invariant = await run(
        "v2",
        "eval",
        "approve",
        "--key",
        alice,
        "--item",
        GUARD,
        "--intent",
        INTENT,
      );
      expect([invariant.code, codeOf(invariant)]).toEqual([2, "eval.intent-covers-invariant"]);
      const signed = await run(
        "v2",
        "eval",
        "approve",
        "--key",
        alice,
        "--item",
        LOOKS,
        "--intent",
        INTENT,
        "--reason",
        "orders moved",
      );
      expect(signed.code).toBe(0);
      expect(entriesOf().at(-1)).toMatchObject({
        itemId: LOOKS,
        changeKind: "semantic",
        intentChangeId: `intent-change:${INTENT}`,
        cohorts: ["*", "region:eu"],
      });
      expect(
        (
          envelope(await run("v2", "eval", "review", "--list")).result as {
            states: Record<string, number>;
          }
        ).states.stale,
      ).toBe(1);

      // retiring a case needs an intent change too
      expect(
        codeOf(await run("v2", "eval", "deprecate", LOOKS, "--key", alice, "--reason", "gone")),
      ).toBe("eval.intent-required");
      expect(
        codeOf(
          await run(
            "v2",
            "eval",
            "deprecate",
            GUARD,
            "--key",
            alice,
            "--reason",
            "gone",
            "--intent",
            INTENT,
          ),
        ),
      ).toBe("eval.intent-covers-invariant");

      // the gate: with the honest ledger, the two stale ones aside, the intent rules find nothing
      const gate = (...more: string[]) =>
        agboss(
          [
            "gate",
            "check",
            "protected",
            "--application",
            app("v2"),
            "--project",
            dir,
            "--json",
            ...more,
          ],
          dir,
        );
      expect((await gate()).stdout).not.toContain("eval.intent-");
      // a hand-made line (the ledger is text an agent can edit): a structural record of a rewrite the batch signature does not cover
      const lines = readFileSync(join(dir, "eval", "approvals.jsonl"), "utf8")
        .trim()
        .split("\n");
      const forged = JSON.parse(lines.at(-1) ?? "{}") as {
        batchId: string;
        entries: { changeKind: string }[];
      };
      forged.batchId = "forged-batch";
      const [entry] = forged.entries;
      if (entry !== undefined) entry.changeKind = "structural";
      appendFileSync(join(dir, "eval", "approvals.jsonl"), `${JSON.stringify(forged)}\n`);
      const held = await gate();
      expect(held.code).toBe(7);
      expect(held.stdout).toContain("eval.approval-signature-invalid");
    }, 240_000);

    it("an invariant is retired only by deprecate --invariant: a case that guards one, under no intent change, with a reason; the record is an invariant-retire the gate accepts", async () => {
      const { dir, key, entriesOf, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      expect((await run("v1", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );
      const before = entriesOf().length;
      const refuse = async (item: string, ...more: string[]) => {
        const call = await run(
          "v1",
          "eval",
          "deprecate",
          item,
          "--invariant",
          "--key",
          alice,
          ...more,
        );
        expect([call.code, codeOf(call)]).toEqual([2, "usage.option-value"]);
      };
      await refuse(GUARD, "--reason", "withdrawn", "--intent", INTENT);
      await refuse(LOOKS, "--reason", "withdrawn");
      expect(entriesOf()).toHaveLength(before);
      const silent = await run("v1", "eval", "deprecate", GUARD, "--invariant", "--key", alice);
      expect(silent.code).not.toBe(0);
      expect(entriesOf()).toHaveLength(before);
      const retired = await run(
        "v1",
        "eval",
        "deprecate",
        GUARD,
        "--invariant",
        "--key",
        alice,
        "--reason",
        "the rule was withdrawn",
      );
      expect(retired.code).toBe(0);
      const last = entriesOf().at(-1);
      expect(last).toMatchObject({
        itemId: GUARD,
        changeKind: ChangeKind.InvariantRetire,
        reason: "the rule was withdrawn",
        isInvariant: true,
      });
      expect(last).not.toHaveProperty("intentChangeId");
      const gate = await agboss(
        ["gate", "check", "protected", "--application", app("v1"), "--project", dir, "--json"],
        dir,
      );
      expect(gate.stdout).not.toContain("eval.intent-");
    }, 240_000);

    it("an invalid intent change file is a problem of the gate, and a draft is no unsigned item", async () => {
      const { dir, key, writeIntent, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      mkdirSync(join(dir, "eval-suites", "baselines"), { recursive: true });
      writeFileSync(join(dir, "eval-suites", "baselines", "x.baseline.json"), "{}");
      const gate = () =>
        agboss(
          ["gate", "check", "protected", "--application", app("v1"), "--project", dir, "--json"],
          dir,
        );
      writeIntent(intentText("region:eu"));
      // a draft decides nothing
      expect((await gate()).stdout).not.toContain("intent-change:");
      writeIntent("id: order-8\nworkflow: lookup-workflow\nstatus: approved\n");
      const bad = await gate();
      expect(bad.code).toBe(7);
      expect(bad.stdout).toContain("eval.intent-invalid");
      expect(existsSync(join(dir, ...INTENT_FILE))).toBe(true);
    }, 240_000);

    it("a person who signs the rewrite as structural (misled by a label, or by a command that is not this one) is found by the gate from the parts that moved", async () => {
      const { dir, key, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      expect((await run("v1", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );
      await signAsStructural(dir, alice, run, "v2", LOOKS, ["*", "region:eu"]);
      const gate = await agboss(
        ["gate", "check", "protected", "--application", app("v2"), "--project", dir, "--json"],
        dir,
      );
      expect(gate.stdout).toContain("eval.intent-required");
      expect(gate.code).toBe(7);
      // `gate check --pr` reads the tree as data and loads no module: the intent rules hold there too (they read the ledger and YAML)
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "p", agboss: { application: app("v2") } }),
      );
      const data = await agboss(
        ["gate", "check", "pull-request", "--pr", ".", "--project", dir, "--json"],
        dir,
      );
      expect(data.stdout).toContain("eval.intent-required");
      expect(data.code).toBe(7);
    }, 240_000);

    it("a failed approved case says whether it regressed or its expectation moved, and a draft intent change that covers its cohort annotates it without excusing it", async () => {
      const { dir, key, writeIntent, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      expect((await run("v1", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );
      const attributions = (call: AgbossCall): Record<string, unknown> => {
        const report = envelope(call).result as {
          cases: { name: string; attribution?: unknown }[];
        };
        return Object.fromEntries(report.cases.map((one) => [one.name, one.attribution]));
      };
      // v2 rewrote what its cases expect and nobody signed it: the cases fail (the desk looks order 7 up) and say so
      const unsigned = await run("v2", "eval", "run", "--suite", SUITE);
      expect(attributions(unsigned)).toMatchObject({ "looks-up": { kind: "unsigned-rewrite" } });
      // a draft intent change nobody signed changes nothing for a case whose rewrite is unsigned
      writeIntent(intentText("region:eu"));
      expect(attributions(await run("v2", "eval", "run", "--suite", SUITE))).toMatchObject({
        "looks-up": { kind: "unsigned-rewrite" },
      });
      expect(
        JSON.stringify(attributions(await run("v2", "eval", "run", "--suite", SUITE))),
      ).not.toContain("intentDriftSuspected");
    }, 240_000);

    it("a failed approved case whose expectation was not rewritten is RegressionDetected; a draft intent change over its cohort annotates it with the evidence and changes no exit code; an invariant is never annotated", async () => {
      const { dir, key, writeIntent, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      // v2's cases are what was approved, and they fail: the desk looks order 7 up
      expect((await run("v2", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );
      const casesOf = (
        call: AgbossCall,
      ): Record<
        string,
        | {
            kind?: string;
            intentDriftSuspected?: { intentChangeIds: string[]; evidence: { mineRunId: string }[] };
          }
        | undefined
      > => {
        const report = envelope(call).result as { cases: { name: string; attribution?: never }[] };
        return Object.fromEntries(report.cases.map((one) => [one.name, one.attribution]));
      };
      const plain = await run("v2", "eval", "run", "--suite", SUITE);
      expect(casesOf(plain)).toMatchObject({
        "looks-up": { kind: "RegressionDetected" },
        guard: { kind: "RegressionDetected" },
      });
      expect(JSON.stringify(casesOf(plain))).not.toContain("intentDriftSuspected");

      writeIntent(
        intentText(
          "region:eu",
          "evidence:\n  - mineRunId: mine-1\n    clusterId: lookup/route\n    executionIds: [e1]\n    summary: 5 corrections\n",
        ),
      );
      const drifted = await run("v2", "eval", "run", "--suite", SUITE);
      const found = casesOf(drifted);
      expect(found["looks-up"]).toMatchObject({
        kind: "RegressionDetected",
        intentDriftSuspected: {
          intentChangeIds: [`intent-change:${INTENT}`],
          evidence: [{ mineRunId: "mine-1" }],
        },
      });
      expect(found.guard).toEqual({ kind: "RegressionDetected" });
      // it is an annotation: the exit code is the one the failure had, the case still failed
      expect(drifted.code).toBe(plain.code);
      expect(drifted.stdout).toContain("intentDriftSuspected");
    }, 240_000);

    it("a case rewritten under an approved intent change in this change set is judged against its new expectation; the base branch's own approvals are older than the change set", async () => {
      const { dir, key, writeIntent, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      expect((await run("v1", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );
      writeIntent(intentText("region:eu"));
      expect(
        (await run("v2", "eval", "approve", "--key", alice, "--item", `intent-change:${INTENT}`))
          .code,
      ).toBe(0);
      expect(
        (await run("v2", "eval", "approve", "--key", alice, "--item", LOOKS, "--intent", INTENT))
          .code,
      ).toBe(0);
      const kindOf = (call: AgbossCall): unknown => {
        const report = envelope(call).result as {
          cases: { name: string; attribution?: { kind?: string } }[];
        };
        return report.cases.find((one) => one.name === "looks-up")?.attribution?.kind;
      };
      expect(kindOf(await run("v2", "eval", "run", "--suite", SUITE))).toBe(
        "against-rewritten-expectation",
      );
      // the base branch holds the ledger as it is: the rewrite is no part of this change set
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
          cwd: dir,
          stdio: "pipe",
        });
      git("init", "-q", "-b", "main");
      git("add", "gates.yaml", "signers.jsonl", "eval");
      git("commit", "-q", "-m", "base");
      expect(kindOf(await run("v2", "eval", "run", "--suite", SUITE, "--base", "HEAD"))).toBe(
        "RegressionDetected",
      );
    }, 240_000);

    it("--save-baseline refuses to bind a gate to a change of what is right that no approved intent change covers", async () => {
      const { dir, key, run } = project();
      const alice = key("alice");
      expect((await agboss(["signers", "init", "--key", alice, "--id", "alice"], dir)).code).toBe(
        0,
      );
      expect((await run("v2", "eval", "approve", "--key", alice, "--reason", "first")).code).toBe(
        0,
      );
      // v1 passes (the desk looks order 7 up); its expectations are v2's rewritten, signed as structural
      await signAsStructural(dir, alice, run, "v1", LOOKS, ["*", "region:eu"]);
      const saved = await run("v1", "eval", "run", "--suite", SUITE, "--save-baseline");
      expect(saved.code).not.toBe(0);
      expect(saved.stdout + saved.stderr).toContain("eval.intent-required");
      expect(existsSync(join(dir, "eval-suites", "baselines", `${SUITE}.baseline.json`))).toBe(
        false,
      );
    }, 240_000);
  },
);
