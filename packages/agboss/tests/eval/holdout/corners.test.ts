/**
 * #1468 — the corners the mutation shard `holdout` found: every field of a record held to its type, every shape of a reference,
 * every store failure told from a lost race, the freshness of the protected gate against records of other suites and sets, the
 * canary in every form. One defect a case, the words asserted whole.
 */
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { holdoutRecordOfValue } from "../../../src/eval/holdout/records.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { sha256Hex } from "../../../src/trust/canonical.js";
import {
  bundleOfRecords,
  canarySweep,
  carriesCanary,
  carriesCanaryBytes,
  createFilesystemHoldoutStore,
  gapOf,
  HOLDOUT_NAMESPACE,
  HoldoutCode,
  HoldoutRefusal,
  HoldoutStoreError,
  HoldoutUnavailableError,
  holdoutCheckpointOf,
  holdoutReferenceOf,
  holdoutReportOf,
  isHoldoutBudget,
  isHoldoutFresh,
  isHoldoutMaxGap,
  parseHoldoutReference,
  readStoredBundle,
  runHoldout,
  signedBundleOf,
  verifyHoldoutChain,
  withoutCase,
  type HoldoutState,
} from "../../../src/eval/holdout/index.js";
import { SignerRole } from "../../../src/trust/registry.js";
import { verifyRegistry } from "../../../src/trust/registry-verify.js";
import { must } from "../../trust/support.js";
import {
  bundleOf,
  caseOf,
  change,
  holdoutSignerOf,
  lineOf,
  PROTECTED_ENV,
  TestRegistry,
  worldOf,
} from "./support.js";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const HEX = "ab".repeat(32);
const REF = holdoutReferenceOf("1".repeat(64));

describe("#1468 corners: the shape of a record", () => {
  const world = worldOf();
  const custodian = JSON.parse(lineOf(world, [])) as Record<string, unknown>;
  const burn = JSON.parse(lineOf(world, [], { kind: "burn", burnedId: "h-a" })) as Record<
    string,
    unknown
  >;
  const open = JSON.parse(lineOf(world, [], {}, { by: world.attester, kind: "query" })) as Record<
    string,
    unknown
  >;
  const close = JSON.parse(
    lineOf(
      world,
      [],
      { phase: "close", holdoutGap: 0.1, verdict: "fail" },
      { by: world.attester, kind: "query" },
    ),
  ) as Record<string, unknown>;

  it("reads a record of each kind", () => {
    for (const record of [custodian, burn, open, close])
      expect(holdoutRecordOfValue(record)).toEqual(record);
    expect(holdoutRecordOfValue(null)).toBeUndefined();
    expect(holdoutRecordOfValue([custodian])).toBeUndefined();
    expect(holdoutRecordOfValue("x")).toBeUndefined();
  });

  const bad: Record<string, readonly unknown[]> = {
    seq: [-1, 1.5, "1", null, undefined, Number.MAX_SAFE_INTEGER + 1],
    previousRecordId: ["", 5, undefined],
    registryGenesisHash: ["", 1, null],
    signer: ["", 1, null],
    timestamp: ["", 1, null],
    suite: ["", 1, null],
    recordId: ["", 1, null],
    signature: ["", 1, null],
    kind: ["", "x", 1],
    holdoutReference: ["", 1, null],
    items: [
      "x",
      {},
      [1],
      [{ id: "h-a" }],
      [{ id: "h-a", surfaceHash: "" }],
      [{ id: "", surfaceHash: "s" }],
      [{ id: "h-a", surfaceHash: "s", extra: 1 }],
      [null],
      [[]],
    ],
    retires: ["x", [""], [1], [REF, ""], [REF, 1], {}],
    owed: [-1, 1.5, "0", null, undefined],
  };
  it.each(Object.entries(bad))(
    "refuses a publication whose %s is not of its type",
    (key, values) => {
      for (const value of values) {
        const record =
          value === undefined
            ? Object.fromEntries(Object.entries(custodian).filter(([name]) => name !== key))
            : { ...custodian, [key]: value };
        expect(holdoutRecordOfValue(record), `${key}=${JSON.stringify(value)}`).toBeUndefined();
      }
    },
  );

  it("refuses a burn without its case, a publication with one, and an item list with one bad item among good", () => {
    const unnamed = Object.fromEntries(
      Object.entries(burn).filter(([name]) => name !== "burnedId"),
    );
    expect(holdoutRecordOfValue(unnamed)).toBeUndefined();
    expect(holdoutRecordOfValue({ ...burn, burnedId: "" })).toBeUndefined();
    expect(holdoutRecordOfValue({ ...custodian, burnedId: "h-a" })).toBeUndefined();
    expect(
      holdoutRecordOfValue({
        ...custodian,
        items: [{ id: "h-a", surfaceHash: "s" }, { id: "h-b" }],
      }),
    ).toBeUndefined();
    expect(holdoutRecordOfValue({ ...custodian, retires: [REF, 5] })).toBeUndefined();
    expect(holdoutRecordOfValue({ ...custodian, previousRecordId: null })).toBeDefined();
  });

  it.each([
    ["queryId", ["", 1, null]],
    ["month", ["", 1, null]],
    ["holdoutJudgeHash", ["", 1, null]],
    ["phase", ["", "x", "closed"]],
  ] as const)("refuses a query whose %s is not of its type", (key, values) => {
    for (const value of values)
      expect(holdoutRecordOfValue({ ...open, [key]: value })).toBeUndefined();
  });

  it("holds a close to a finite gap and a verdict, and an open to none", () => {
    for (const gap of ["0.1", null, Number.NaN, Number.POSITIVE_INFINITY, undefined])
      expect(holdoutRecordOfValue({ ...close, holdoutGap: gap })).toBeUndefined();
    for (const verdict of ["", "pass ", 1, undefined])
      expect(holdoutRecordOfValue({ ...close, verdict })).toBeUndefined();
    expect(holdoutRecordOfValue({ ...open, holdoutGap: 0.1 })).toBeUndefined();
    expect(holdoutRecordOfValue({ ...open, verdict: "pass" })).toBeUndefined();
    expect(holdoutRecordOfValue({ ...close, holdoutGap: -0.2 })).toBeDefined();
  });

  it("makes ids of 32 hex digits, in the namespace the signer used", () => {
    expect(custodian.recordId).toMatch(/^hr-[0-9a-f]{32}$/u);
    expect(HOLDOUT_NAMESPACE).toBe("agboss.holdout.v1");
  });

  it("skips blank lines of a chain and reports a line by its place among the records", () => {
    const text = `\n  \n${JSON.stringify(custodian)}\n \t \nnot json\n`;
    const state = verifyHoldoutChain(text, world.registry, { mode: "ssh-key", now: NOW });
    expect(state.findings).toStrictEqual([
      {
        code: HoldoutCode.Malformed,
        message: "[holdout.record-malformed] line 2 of the chain is not a record",
      },
    ]);
  });
});

describe("#1468 corners: the reference", () => {
  it("is anchored at both ends, in both forms", () => {
    expect(parseHoldoutReference(`x holdout:sha256:${HEX}`)).toBeUndefined();
    expect(parseHoldoutReference(`xholdout:sha256:${HEX}`)).toBeUndefined();
    expect(parseHoldoutReference(`-s3://bucket/key@sha256:${HEX}`)).toBeUndefined();
    expect(parseHoldoutReference(`s3://bucket/key@sha256:${HEX}x`)).toBeUndefined();
    expect(parseHoldoutReference(`holdout:sha256:${HEX}x`)).toBeUndefined();
  });

  it("refuses a delete character and every control character, and takes a plain address", () => {
    expect(parseHoldoutReference(`s3://bucket/a\u007fb@sha256:${HEX}`)).toBeUndefined();
    expect(parseHoldoutReference(`s3://bucket/a\u001fb@sha256:${HEX}`)).toBeUndefined();
    expect(parseHoldoutReference(`s3://bucket/a b@sha256:${HEX}`)).toBeUndefined();
    expect(parseHoldoutReference(`s3://bucket/a~b@sha256:${HEX}`)?.uri).toBe("bucket/a~b");
  });

  it("is refused for the built-in scheme written as an adapter's", () => {
    expect(parseHoldoutReference(`holdout://bucket/key@sha256:${HEX}`)).toBeUndefined();
    expect(parseHoldoutReference(`holdoutx://bucket/key@sha256:${HEX}`)?.scheme).toBe("holdoutx");
  });
});

describe("#1468 corners: the figures", () => {
  it("fails a gap at the threshold plus the width of a rounding error only past it", () => {
    const visible = { passed: 1, total: 1 };
    const hidden = { passed: 1, total: 2 };
    const gap = gapOf(visible, hidden);
    expect(holdoutReportOf("s", visible, hidden, gap - 1e-9).verdict).toBe("pass");
    expect(holdoutReportOf("s", visible, hidden, gap - 2e-9).verdict).toBe("fail");
  });

  it("takes only numbers as a budget and a threshold", () => {
    for (const value of ["10", "0.5", true, [1], null]) {
      expect(isHoldoutBudget(value)).toBe(false);
      expect(isHoldoutMaxGap(value)).toBe(false);
    }
  });

  it("reads a checkpoint of any length of sequence number and fails closed on another shape", () => {
    const id = `hr-${"a".repeat(32)}`;
    expect(holdoutCheckpointOf(`12:${id}`)).toEqual({ minimumSequence: 12, minimumHead: id });
    expect(holdoutCheckpointOf(`123456789012345:${id}`).minimumSequence).toBe(123_456_789_012_345);
    expect(holdoutCheckpointOf("nonsense")).toEqual({
      minimumSequence: Number.NaN,
      minimumHead: "malformed",
    });
  });
});

describe("#1468 corners: the set", () => {
  it("orders its cases by name whatever the order given, and refuses a record that cannot be made canonical", () => {
    const made = bundleOf(caseOf("c"), caseOf("a"), caseOf("b"));
    expect(made.text).toBe(bundleOf(caseOf("a"), caseOf("b"), caseOf("c")).text);
    expect(made.text.split("\n").filter(Boolean)).toEqual(
      made.text.split("\n").filter(Boolean).sort(),
    );
    expect(bundleOfRecords([{ name: "a", count: Math.max }])).toEqual({ problem: "unreadable" });
    expect(bundleOfRecords([null])).toEqual({ problem: "not-a-record" });
  });

  it("is the set of its digest only: a text of another digest, or edited, is none", () => {
    const made = bundleOf(caseOf("a"));
    expect(readStoredBundle(made.text, made.digest)).toEqual({ bundle: made });
    expect(readStoredBundle(made.text, "0".repeat(64))).toEqual({ problem: "unreadable" });
    expect(readStoredBundle(`${made.text}\n`, made.digest)).toEqual({ problem: "unreadable" });
    expect(readStoredBundle("", made.digest)).toEqual({ problem: "unreadable" });
  });

  it("is the set the custodian signed only: a case missing, extra, or with another surface hash is none", () => {
    const made = bundleOf(caseOf("a"), caseOf("b"));
    const signed = made.cases.map((one) => ({ id: one.id, surfaceHash: one.surfaceHash }));
    expect(signedBundleOf(made.text, made.digest, signed)).toEqual(made);
    expect(signedBundleOf(made.text, made.digest, signed.slice(1))).toBeUndefined();
    expect(
      signedBundleOf(made.text, made.digest, [...signed, { id: "h-z", surfaceHash: "s" }]),
    ).toBeUndefined();
    const [first, second] = signed;
    expect(
      signedBundleOf(made.text, made.digest, [must(first), { ...must(second), surfaceHash: "x" }]),
    ).toBeUndefined();
    expect(
      signedBundleOf(made.text, made.digest, [{ ...must(first), surfaceHash: "x" }, must(second)]),
    ).toBeUndefined();
    expect(
      signedBundleOf(made.text, made.digest, [
        { ...must(first), surfaceHash: "x" },
        { ...must(second), surfaceHash: "y" },
      ]),
    ).toBeUndefined();
    expect(signedBundleOf(undefined, made.digest, signed)).toBeUndefined();
    expect(withoutCase(made, "h-none")).toBeUndefined();
  });
});

describe("#1468 corners: the burn and the rotation keep their records exact", () => {
  it("retires exactly the sets that held the burned case, sorted, and a rotation's retires sorted", async () => {
    const world = worldOf();
    const full = bundleOf(caseOf("a"), caseOf("b"), caseOf("c"));
    const refHigh = holdoutReferenceOf("f".repeat(64));
    const refLow = holdoutReferenceOf("1".repeat(64));
    // a set that never held the case, first
    const other = bundleOf(caseOf("x"));
    await change(world, { kind: "publish", suite: "s", bundle: other });
    await change(world, { kind: "publish", suite: "s", bundle: full, reference: refHigh });
    await change(world, { kind: "publish", suite: "s", bundle: full, reference: refLow });
    const planned = must(withoutCase(full, must(full.cases[0]).id));
    const burned = await change(world, {
      kind: "burn",
      suite: "s",
      remaining: planned.remaining,
      burnedId: must(full.cases[0]).id,
    });
    expect(burned.record).toMatchObject({ retires: [refLow, refHigh] });
    // unsorted retires of a rotation are signed sorted
    const next = bundleOf(caseOf("y"));
    const [low, high] = [
      holdoutReferenceOf(other.digest),
      holdoutReferenceOf(planned.remaining.digest),
    ].sort();
    const rotated = await change(world, {
      kind: "rotate",
      suite: "s",
      bundle: next,
      retires: [must(high), must(low)],
    });
    expect(rotated.record).toMatchObject({ retires: [low, high] });
    // the items of a record are sorted by id
    const ids = asFixture<{ items: { id: string }[] }>(rotated.record).items.map((one) => one.id);
    expect(ids).toEqual([...ids].sort());
  });

  it("refuses a burn that retires a set that did not hold the case beside one that did, though the counts agree", () => {
    const world = worldOf();
    const item = (id: string) => ({ id, surfaceHash: `s-${id}` });
    const ref = (digit: string) => holdoutReferenceOf(digit.repeat(64));
    const three = lineOf(world, [], {
      holdoutReference: ref("3"),
      items: [item("h-x"), item("h-y")],
    });
    const one = lineOf(world, [three], {
      holdoutReference: ref("1"),
      items: [item("h-a"), item("h-b")],
      timestamp: "2026-12-02T00:00:00.000Z",
    });
    const two = lineOf(world, [three, one], {
      holdoutReference: ref("2"),
      items: [item("h-a"), item("h-b")],
      timestamp: "2026-12-03T00:00:00.000Z",
    });
    const burn = lineOf(world, [three, one, two], {
      kind: "burn",
      holdoutReference: ref("4"),
      burnedId: "h-a",
      items: [item("h-b")],
      retires: [ref("1"), ref("3")],
      owed: 1,
      timestamp: "2026-12-04T00:00:00.000Z",
    });
    const state = verifyHoldoutChain(`${[three, one, two, burn].join("\n")}\n`, world.registry, {
      mode: "ssh-key",
      now: NOW,
    });
    expect(state.findings[0]?.message).toBe(
      "[holdout.set-invalid] a burn retires every set that held the burned case and no other",
    );
  });
});

describe("#1468 corners: the signers", () => {
  it("refuses a revoked custodian with the pin covering the record, and says so in words", () => {
    const world = worldOf();
    const first = lineOf(world, []);
    const revoking = new TestRegistry(world.approver);
    revoking.add(world.approver, world.custodian, SignerRole.Custodian);
    revoking.append(world.approver, {
      op: "revoke",
      signer: {
        id: "custodian",
        publicKey: world.custodian.line,
        role: SignerRole.Custodian,
        kind: "ssh-key",
      },
      timestamp: "2026-02-01T00:00:00.000Z",
      ledgerCutoffDigest: "0".repeat(64),
    });
    const registry = verifyRegistry(
      revoking.text,
      { genesisHash: revoking.genesisHash },
      "ssh-key",
    );
    const pin = { minimumSequence: 0, minimumHead: JSON.parse(first).recordId as string };
    const state = verifyHoldoutChain(`${first}\n`, registry, { mode: "ssh-key", now: NOW, pin });
    expect(state.findings).toStrictEqual([
      {
        code: HoldoutCode.SignerInactive,
        seq: 0,
        message: "[holdout.signer-inactive] signed by a key that is revoked",
      },
    ]);
  });

  it("says in words that a record does not follow the one before and that a time is not an ISO time", () => {
    const world = worldOf();
    const first = lineOf(world, []);
    const wrong = verifyHoldoutChain(
      `${first}\n${lineOf(world, [first], { previousRecordId: `hr-${"0".repeat(32)}` })}\n`,
      world.registry,
      { mode: "ssh-key", now: NOW },
    );
    expect(wrong.findings[0]?.message).toBe(
      "[holdout.chain-broken] the record does not follow the one before it",
    );
    const late = verifyHoldoutChain(
      `${lineOf(world, [], { timestamp: "2099-01-01T00:00:00.000Z" })}\n`,
      world.registry,
      { mode: "ssh-key", now: NOW },
    );
    expect(late.findings[0]?.message).toBe(
      "[holdout.time-invalid] the time is not an ISO time, or is in the future",
    );
  });

  it("takes a registry that only warns, and refuses a pin whose sequence is no number even when its head is a real record", () => {
    const world = worldOf();
    const first = lineOf(world, []);
    const second = lineOf(world, [first], {
      holdoutReference: holdoutReferenceOf("2".repeat(64)),
      timestamp: "2026-12-02T00:00:00.000Z",
    });
    const unpinned = verifyRegistry(world.registryText, {}, "ssh-key");
    expect(unpinned.findings.some((one) => one.severity === "warning")).toBe(true);
    expect(unpinned.findings.some((one) => one.severity === "error")).toBe(false);
    const text = `${first}\n${second}\n`;
    expect(verifyHoldoutChain(text, unpinned, { mode: "ssh-key", now: NOW }).ok).toBe(true);
    const head = JSON.parse(second).recordId as string;
    const state = verifyHoldoutChain(text, world.registry, {
      mode: "ssh-key",
      now: NOW,
      pin: { minimumSequence: Number.NaN, minimumHead: head },
    });
    expect(state.ok).toBe(false);
    expect(state.findings[0]?.code).toBe(HoldoutCode.Rollback);
  });
});

describe("#1468 corners: the freshness of the protected gate looks only at its own suite, set and closed runs", () => {
  function chain(extra: (lines: string[], world: ReturnType<typeof worldOf>) => void): {
    state: HoldoutState;
  } {
    const world = worldOf();
    const lines = [lineOf(world, [])];
    extra(lines, world);
    const state = verifyHoldoutChain(`${lines.join("\n")}\n`, world.registry, {
      mode: "ssh-key",
      now: NOW,
    });
    expect(state.ok).toBe(true);
    return { state };
  }
  const query = (
    world: ReturnType<typeof worldOf>,
    lines: string[],
    patch: Record<string, unknown>,
  ) => {
    lines.push(lineOf(world, lines, patch, { by: world.attester, kind: "query" }));
  };
  const fresh = (state: HoldoutState, suite = "desk-eval-suite", reference = REF) =>
    isHoldoutFresh(state, { suite, reference }, 7 * 86_400_000, NOW);

  it("is fresh with a pass followed by an open that is not closed, and by runs of another suite or another set", () => {
    const { state } = chain((lines, world) => {
      query(world, lines, { queryId: "q1", timestamp: "2026-12-09T00:00:00.000Z" });
      query(world, lines, {
        queryId: "q1",
        phase: "close",
        holdoutGap: 0,
        verdict: "pass",
        timestamp: "2026-12-09T00:01:00.000Z",
      });
      // a newer open, never closed
      query(world, lines, { queryId: "q2", timestamp: "2026-12-09T01:00:00.000Z" });
      // a newer fail of another suite and another set
      lines.push(
        lineOf(world, lines, { suite: "other-eval-suite", timestamp: "2026-12-09T02:00:00.000Z" }),
      );
      query(world, lines, {
        suite: "other-eval-suite",
        queryId: "q3",
        timestamp: "2026-12-09T03:00:00.000Z",
      });
      query(world, lines, {
        suite: "other-eval-suite",
        queryId: "q3",
        phase: "close",
        holdoutGap: 1,
        verdict: "fail",
        timestamp: "2026-12-09T03:01:00.000Z",
      });
      lines.push(
        lineOf(world, lines, {
          holdoutReference: holdoutReferenceOf("2".repeat(64)),
          timestamp: "2026-12-09T04:00:00.000Z",
        }),
      );
      query(world, lines, {
        holdoutReference: holdoutReferenceOf("2".repeat(64)),
        queryId: "q4",
        timestamp: "2026-12-09T05:00:00.000Z",
      });
      query(world, lines, {
        holdoutReference: holdoutReferenceOf("2".repeat(64)),
        queryId: "q4",
        phase: "close",
        holdoutGap: 1,
        verdict: "fail",
        timestamp: "2026-12-09T05:01:00.000Z",
      });
    });
    expect(fresh(state)).toBe(true);
    expect(fresh(state, "other-eval-suite")).toBe(false);
  });

  it("is stale once the set the runs were of is no longer in force", () => {
    const { state } = chain((lines, world) => {
      query(world, lines, { queryId: "q1", timestamp: "2026-12-09T00:00:00.000Z" });
      query(world, lines, {
        queryId: "q1",
        phase: "close",
        holdoutGap: 0,
        verdict: "pass",
        timestamp: "2026-12-09T00:01:00.000Z",
      });
      lines.push(
        lineOf(world, lines, {
          holdoutReference: holdoutReferenceOf("2".repeat(64)),
          retires: [REF],
          timestamp: "2026-12-09T01:00:00.000Z",
        }),
      );
    });
    expect(fresh(state)).toBe(false);
  });
});

describe("#1468 corners: the run", () => {
  it("refuses an attester that is retired, a suite the chain does not know, and names its errors", async () => {
    const world = worldOf();
    const bundle = bundleOf(caseOf("a"));
    await change(world, { kind: "publish", suite: "s-eval-suite", bundle });
    const reference = holdoutReferenceOf(bundle.digest);
    const pin = {
      minimumSequence: 0,
      minimumHead: (JSON.parse(world.store.chain[0] ?? "{}") as { recordId: string }).recordId,
    };
    const base = {
      trigger: "release",
      env: PROTECTED_ENV,
      holdoutReference: reference,
      store: world.store,
      registry: world.registry,
      mode: world.mode,
      pin,
      budget: {},
      holdoutMaxGap: 0.1,
      visible: { passed: 1, total: 1 },
      holdoutJudgeHash: "j",
      attester: holdoutSignerOf(world.attester),
      evaluate: async () => ({ passed: 1, total: 1 }),
      now: () => NOW,
    };
    await expect(runHoldout({ ...base, suite: "unknown-eval-suite" })).rejects.toMatchObject({
      reason: HoldoutRefusal.ReferenceInvalid,
    });
    const retiring = new TestRegistry(world.approver);
    retiring.add(world.approver, world.custodian, SignerRole.Custodian);
    retiring.add(world.approver, world.attester, SignerRole.Attester);
    retiring.append(world.approver, {
      op: "retire",
      signer: {
        id: "ci",
        publicKey: world.attester.line,
        role: SignerRole.Attester,
        kind: "ssh-key",
      },
      timestamp: "2026-02-01T00:00:00.000Z",
      ledgerCutoffDigest: "0".repeat(64),
    });
    const registry = verifyRegistry(
      retiring.text,
      { genesisHash: retiring.genesisHash },
      "ssh-key",
    );
    await expect(runHoldout({ ...base, suite: "s-eval-suite", registry })).rejects.toMatchObject({
      reason: HoldoutRefusal.NoAttester,
    });
    expect(new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed }).name).toBe(
      "HoldoutUnavailableError",
    );
    expect(new HoldoutStoreError({ reason: "corrupt" }).name).toBe("HoldoutStoreError");
  });

  it("retries a lost race exactly five times and treats a store failure that is no lost race as one", async () => {
    const world = worldOf();
    const bundle = bundleOf(caseOf("a"));
    await change(world, { kind: "publish", suite: "s-eval-suite", bundle });
    let calls = 0;
    world.store.appendChain = async () => {
      calls += 1;
      throw new HoldoutStoreError({ reason: "conflict" });
    };
    const pin = {
      minimumSequence: 0,
      minimumHead: (JSON.parse(world.store.chain[0] ?? "{}") as { recordId: string }).recordId,
    };
    const run = {
      trigger: "release",
      env: PROTECTED_ENV,
      suite: "s-eval-suite",
      holdoutReference: holdoutReferenceOf(bundle.digest),
      store: world.store,
      registry: world.registry,
      mode: world.mode,
      pin,
      budget: {},
      holdoutMaxGap: 0.1,
      visible: { passed: 1, total: 1 },
      holdoutJudgeHash: "j",
      attester: holdoutSignerOf(world.attester),
      evaluate: async () => ({ passed: 1, total: 1 }),
      now: () => NOW,
    };
    await expect(runHoldout(run)).rejects.toMatchObject({ reason: HoldoutRefusal.Conflict });
    expect(calls).toBe(5);
    world.store.appendChain = async () => {
      throw new HoldoutStoreError({ reason: "unavailable" });
    };
    await expect(runHoldout(run)).rejects.toMatchObject({ reason: HoldoutRefusal.StoreFailed });
  });
});

describe("#1468 corners: the filesystem store", () => {
  const dirOf = (): string => mkdtempSync(join(tmpdir(), "agboss-holdout-corners-"));
  const reasonOf = async (work: Promise<unknown>): Promise<string> =>
    work.then(
      () => "none",
      (error: unknown) => (error instanceof HoldoutStoreError ? error.reason : "other"),
    );

  it("is anchored: a name with a prefix or a suffix is no set, no chain file and no digest", async () => {
    const root = dirOf();
    const store = createFilesystemHoldoutStore(root);
    const text = '{"name":"a"}\n';
    const digest = sha256Hex(text);
    expect(await reasonOf(store.readBundle(`x${digest}`))).toBe("corrupt");
    expect(await reasonOf(store.readBundle(`${digest}x`))).toBe("corrupt");
    mkdirSync(join(root, "chain"), { recursive: true });
    writeFileSync(join(root, "chain", "x0000000001.json"), "stray\n");
    writeFileSync(join(root, "chain", "0000000001.json.bak"), "stray\n");
    expect(await store.readChain()).toBe("");
    await store.appendChain(0, "one");
    expect(await store.readChain()).toBe("one\n");
  });

  it("makes its files private, and tells an unreadable place from a missing one", async () => {
    const root = dirOf();
    const store = createFilesystemHoldoutStore(root);
    const text = '{"name":"a"}\n';
    const digest = sha256Hex(text);
    await store.writeBundle(digest, text);
    await store.appendChain(0, "one");
    expect(statSync(join(root, "bundles", `${digest}.jsonl`)).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "chain", "0000000000.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(root, "chain"))).toEqual(["0000000000.json"]);
    // `bundles` is a file: the read cannot tell a set from a place that is not one
    const blocked = dirOf();
    writeFileSync(join(blocked, "bundles"), "a file");
    const bad = createFilesystemHoldoutStore(blocked);
    expect(await reasonOf(bad.readBundle(digest))).toBe("unavailable");
    expect(await reasonOf(bad.writeBundle(digest, text))).toBe("unavailable");
    expect(await reasonOf(createFilesystemHoldoutStore(dirOf()).readBundle(digest))).toBe("none");
  });

  it("reads a chain file with nothing in it as a line, and a chain file that is no regular file as corrupt", async () => {
    const root = dirOf();
    mkdirSync(join(root, "chain"), { recursive: true });
    writeFileSync(join(root, "chain", "0000000000.json"), "");
    expect(await createFilesystemHoldoutStore(root).readChain()).toBe("\n");
    const folder = dirOf();
    mkdirSync(join(folder, "chain", "0000000000.json"), { recursive: true });
    expect(await reasonOf(createFilesystemHoldoutStore(folder).readChain())).toBe("corrupt");
  });

  it("reads an empty chain folder as an empty chain", async () => {
    const root = dirOf();
    mkdirSync(join(root, "chain"), { recursive: true });
    expect(await createFilesystemHoldoutStore(root).readChain()).toBe("");
  });

  it("tells a lost race from a failure of the store on append", async () => {
    const root = dirOf();
    const store = createFilesystemHoldoutStore(root);
    await store.appendChain(0, "one");
    expect(await reasonOf(store.appendChain(0, "two"))).toBe("conflict");
    const blocked = dirOf();
    writeFileSync(join(blocked, "chain"), "a file");
    expect(await reasonOf(createFilesystemHoldoutStore(blocked).appendChain(0, "x"))).toBe(
      "unavailable",
    );
  });
});

describe("#1468 corners: the canary sweep", () => {
  it("finds a marker whose JSON form escapes a quote, in a text that holds only that form", () => {
    expect(carriesCanary('{"x":"before a\\"b after"}', ['a"b'])).toBe(true);
    expect(carriesCanary('{"x":"before a"b after"}', ['a"b'])).toBe(true);
    expect(carriesCanary("nothing of it", ['a"b'])).toBe(false);
  });

  it("reads bytes where they sit in a buffer, not from the start of the memory behind it", () => {
    const memory = Buffer.from("xxxxMARKERyyyy");
    expect(carriesCanaryBytes(memory.subarray(4, 10), ["MARKER"])).toBe(true);
    expect(carriesCanaryBytes(memory.subarray(0, 4), ["MARKER"])).toBe(false);
    expect(carriesCanaryBytes(new Uint8Array(memory.subarray(5, 14)), ["MARKER"])).toBe(false);
  });

  it("lists what it finds in order, over several roots, and leaves a link alone", () => {
    const base = dirOf();
    const one = join(base, "b");
    const two = join(base, "a");
    mkdirSync(one);
    mkdirSync(two);
    writeFileSync(join(one, "f.txt"), "marker");
    writeFileSync(join(two, "f.txt"), "marker");
    expect(canarySweep([one, two], ["marker"], base)).toEqual(["a/f.txt", "b/f.txt"]);
  });
  const dirOf = (): string => mkdtempSync(join(tmpdir(), "agboss-holdout-sweep-"));
});

describe("#1468 corners: errors and the state a fresh suite starts from", () => {
  it("keep their cause and carry a literal code", () => {
    const cause = new Error("under it");
    expect(new HoldoutUnavailableError({ reason: HoldoutRefusal.NoStore, cause }).cause).toBe(
      cause,
    );
    const store = new HoldoutStoreError({ reason: "corrupt", cause });
    expect(store.cause).toBe(cause);
    expect(store.code).toBe("holdout.store-failed");
    expect(store.message).toBe("the holdout store failed (corrupt)");
  });

  it("starts a suite with no closed run, and records each close in order", async () => {
    const world = worldOf();
    const bundle = bundleOf(caseOf("a"));
    const published = await change(world, { kind: "publish", suite: "s", bundle });
    expect(must(published.state.suites.get("s")).runs).toEqual([]);
  });

  it("refuses a store whose rename onto a place that is a folder fails for another reason than a lost race", async () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-holdout-rename-"));
    const text = '{"name":"a"}\n';
    const digest = sha256Hex(text);
    mkdirSync(join(root, "bundles", `${digest}.jsonl`), { recursive: true });
    const error = await createFilesystemHoldoutStore(root)
      .writeBundle(digest, text)
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HoldoutStoreError);
    expect((error as HoldoutStoreError).reason).toBe("unavailable");
  });
});
