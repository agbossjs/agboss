/**
 * #1468 — the verification of the holdout's signed state, record by record. Every refusal is a chain made to carry one defect;
 * the finding is asserted whole (code, words, sequence) because a finding that names the wrong record is as wrong as none.
 */
import { describe, expect, it } from "vitest";
import {
  HoldoutCode,
  holdoutCheckpointOf,
  parseHoldoutChain,
  queriesUsedOf,
  verifyHoldoutChain,
  type HoldoutVerifyOptions,
} from "../../../src/eval/holdout/index.js";
import { SignerRole } from "../../../src/trust/registry.js";
import { verifyRegistry } from "../../../src/trust/registry-verify.js";
import { must } from "../../trust/support.js";
import {
  hardwareSigner,
  lineOf,
  softwareSigner,
  TestRegistry,
  worldOf,
  type World,
} from "./support.js";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const options = (
  world: World,
  extra: Partial<HoldoutVerifyOptions> = {},
): HoldoutVerifyOptions => ({
  mode: world.mode,
  now: NOW,
  ...extra,
});
const verify = (
  world: World,
  lines: readonly string[],
  extra: Partial<HoldoutVerifyOptions> = {},
) =>
  verifyHoldoutChain(
    lines.length === 0 ? "" : `${lines.join("\n")}\n`,
    world.registry,
    options(world, extra),
  );

/** The one finding of a chain with one defect. */
const only = (
  world: World,
  lines: readonly string[],
  extra: Partial<HoldoutVerifyOptions> = {},
) => {
  const state = verify(world, lines, extra);
  expect(state.ok).toBe(false);
  expect(state.suites.size).toBe(0);
  return state.findings;
};

const REF = `holdout:sha256:${"1".repeat(64)}`;

describe("#1468: a chain that verifies", () => {
  it("is empty and fine before the first record", () => {
    const state = verify(worldOf(), []);
    expect(state).toMatchObject({ ok: true, findings: [], records: [] });
    expect(state.head).toBeUndefined();
  });

  it("replays a publication, a run and its close into the state of its suite", () => {
    const world = worldOf();
    const first = lineOf(world, []);
    const open = lineOf(
      world,
      [first],
      { timestamp: "2026-12-02T00:00:00.000Z" },
      { by: world.attester, kind: "query" },
    );
    const close = lineOf(
      world,
      [first, open],
      { phase: "close", holdoutGap: 0.05, verdict: "pass", timestamp: "2026-12-02T00:01:00.000Z" },
      { by: world.attester, kind: "query" },
    );
    const state = verify(world, [first, open, close]);
    expect(state.ok).toBe(true);
    expect(state.head).toEqual({ seq: 2, recordId: JSON.parse(close).recordId });
    const suite = must(state.suites.get("desk-eval-suite"));
    expect(suite).toMatchObject({
      latestReference: REF,
      owed: 0,
      burned: [],
      publishedAt: "2026-12-01T00:00:00.000Z",
      changedAt: "2026-12-01T00:00:00.000Z",
    });
    expect([...suite.sets.keys()]).toEqual([REF]);
    expect(queriesUsedOf(suite, "2026-12")).toBe(1);
    expect(queriesUsedOf(suite, "2026-11")).toBe(0);
    expect(queriesUsedOf(undefined, "2026-12")).toBe(0);
  });
});

describe("#1468: forged and replayed records", () => {
  it("refuses a line that is no record", () => {
    const world = worldOf();
    expect(only(world, ["not json"])).toEqual([
      {
        code: HoldoutCode.Malformed,
        message: "[holdout.record-malformed] line 1 of the chain is not a record",
      },
    ]);
    expect(only(world, [lineOf(world, []), "{}"])[0]?.message).toContain("line 2");
  });

  it("refuses a record with a key nothing signed meaningfully", () => {
    const world = worldOf();
    const line = JSON.parse(lineOf(world, [])) as Record<string, unknown>;
    expect(parseHoldoutChain(`${JSON.stringify({ ...line, note: "x" })}\n`).badLine).toBe(1);
  });

  it("refuses a record whose id is not the one its content gives", () => {
    const world = worldOf();
    const line = { ...JSON.parse(lineOf(world, [])), recordId: `hr-${"0".repeat(32)}` };
    expect(only(world, [JSON.stringify(line)])).toEqual([
      {
        code: HoldoutCode.RecordId,
        seq: 0,
        message: "[holdout.record-id] the record id is not the one its content gives",
      },
    ]);
  });

  it("refuses a record edited after it was signed", () => {
    const world = worldOf();
    const line = JSON.parse(lineOf(world, [])) as { owed: number };
    // the id is recomputed by the forger, the signature is not
    const forged = lineOf(world, [], { owed: 0 }).replace('"owed":0', '"owed":0');
    expect(verify(world, [forged]).ok).toBe(true);
    const edited = { ...line, owed: 3 };
    expect(only(world, [JSON.stringify(edited)])[0]?.code).toBe(HoldoutCode.RecordId);
  });

  it("refuses a signature over a record, made in another namespace", () => {
    const world = worldOf();
    const first = lineOf(world, [], {}, { namespace: "agboss.approval.v1" });
    expect(only(world, [first])).toEqual([
      {
        code: HoldoutCode.Signature,
        seq: 0,
        message: "[holdout.signature-invalid] the signature does not verify",
      },
    ]);
  });

  it("refuses a signature that is another key's", () => {
    const world = worldOf();
    const other = softwareSigner("other");
    const line = JSON.parse(lineOf(world, [], {}, { by: other })) as Record<string, unknown>;
    // the record says the custodian signed, the signature is another key's
    const lie = lineOf(world, [], { signer: world.custodian.key.fingerprint }, { by: other });
    expect(JSON.parse(lie).signer).toBe(world.custodian.key.fingerprint);
    expect(line.signer).toBe(other.key.fingerprint);
    expect(only(world, [lie])[0]?.code).toBe(HoldoutCode.Signature);
  });

  it("refuses a key no registered signer holds", () => {
    const world = worldOf();
    expect(only(world, [lineOf(world, [], {}, { by: softwareSigner("stranger") })])).toEqual([
      {
        code: HoldoutCode.UnknownSigner,
        seq: 0,
        message: "[holdout.signer-unknown] signed by a key no registered signer holds",
      },
    ]);
  });

  it("refuses an approver's record: only a custodian publishes, only an attester queries", () => {
    const world = worldOf();
    expect(only(world, [lineOf(world, [], {}, { by: world.approver })])).toEqual([
      {
        code: HoldoutCode.WrongRole,
        seq: 0,
        message: "[holdout.signer-role] a publish record is signed by a custodian",
      },
    ]);
    expect(only(world, [lineOf(world, [], {}, { by: world.attester })])[0]?.code).toBe(
      HoldoutCode.WrongRole,
    );
    const first = lineOf(world, []);
    expect(
      only(world, [first, lineOf(world, [first], {}, { by: world.custodian, kind: "query" })]),
    ).toEqual([
      {
        code: HoldoutCode.WrongRole,
        seq: 1,
        message: "[holdout.signer-role] a query record is signed by a attester",
      },
    ]);
  });

  it("refuses a record bound to another registry", () => {
    const world = worldOf();
    expect(only(world, [lineOf(world, [], { registryGenesisHash: "f".repeat(64) })])).toEqual([
      {
        code: HoldoutCode.Registry,
        seq: 0,
        message: "[holdout.registry-mismatch] the record is bound to another registry",
      },
    ]);
  });

  it("refuses a chain whose registry does not verify", () => {
    const world = worldOf();
    const broken = verifyRegistry(world.registryText, { genesisHash: "0".repeat(64) }, "ssh-key");
    const state = verifyHoldoutChain(`${lineOf(world, [])}\n`, broken, options(world));
    expect(state.ok).toBe(false);
    expect(state.findings).toEqual([
      {
        code: HoldoutCode.Registry,
        message:
          "[holdout.registry-mismatch] the signers' registry does not verify, so no holdout record counts",
      },
    ]);
    const none = verifyRegistry("", {}, "ssh-key");
    expect(verifyHoldoutChain("", none, options(world)).ok).toBe(false);
  });

  it("refuses a gap in the numbers, a record that does not follow the one before, a replayed record", () => {
    const world = worldOf();
    const first = lineOf(world, []);
    const second = lineOf(world, [first], {
      holdoutReference: `holdout:sha256:${"2".repeat(64)}`,
      timestamp: "2026-12-02T00:00:00.000Z",
    });
    expect(only(world, [first, lineOf(world, [first], { seq: 5 })])).toEqual([
      {
        code: HoldoutCode.Sequence,
        seq: 5,
        message: "[holdout.sequence-broken] the sequence numbers are not 0, 1, 2 …",
      },
    ]);
    expect(
      only(world, [first, lineOf(world, [first], { previousRecordId: `hr-${"0".repeat(32)}` })])[0]
        ?.code,
    ).toBe(HoldoutCode.Chain);
    // the first record replayed in the place of the second
    expect(only(world, [first, first])[0]?.code).toBe(HoldoutCode.Sequence);
    // the second record laid after a chain that does not hold the first
    expect(only(world, [second])[0]?.code).toBe(HoldoutCode.Sequence);
    expect(only(world, [first, second.replace(/"seq":1/u, '"seq":0')])[0]?.code).toBe(
      HoldoutCode.Sequence,
    );
  });

  it("refuses a time that is not an ISO time, is in the future, or runs back", () => {
    const world = worldOf();
    for (const bad of [
      "yesterday",
      "2026-12-01",
      "2026-12-01T00:00:00Z",
      "2026-12-10T10:05:00.001Z",
      "2099-01-01T00:00:00.000Z",
    ])
      expect(only(world, [lineOf(world, [], { timestamp: bad })])[0]?.code).toBe(HoldoutCode.Time);
    expect(verify(world, [lineOf(world, [], { timestamp: "2026-12-10T10:05:00.000Z" })]).ok).toBe(
      true,
    );
    const first = lineOf(world, [], { timestamp: "2026-12-05T00:00:00.000Z" });
    const back = lineOf(world, [first], {
      holdoutReference: `holdout:sha256:${"2".repeat(64)}`,
      timestamp: "2026-12-04T23:59:59.999Z",
    });
    expect(only(world, [first, back])).toEqual([
      { code: HoldoutCode.Time, seq: 1, message: "[holdout.time-invalid] the time runs back" },
    ]);
  });

  it("refuses a chain cut back below the pinned head, and one with no pin where CI requires it", () => {
    const world = worldOf();
    const first = lineOf(world, []);
    const second = lineOf(world, [first], {
      holdoutReference: `holdout:sha256:${"2".repeat(64)}`,
      timestamp: "2026-12-02T00:00:00.000Z",
    });
    const pin = { minimumSequence: 1, minimumHead: JSON.parse(second).recordId as string };
    expect(verify(world, [first, second], { pin }).ok).toBe(true);
    expect(only(world, [first], { pin })).toEqual([
      {
        code: HoldoutCode.Rollback,
        message:
          "[holdout.rollback] the chain does not reach the pinned sequence with the pinned record: it was cut back or replaced",
      },
    ]);
    // a longer chain on another history reaches the sequence with another record
    const fork = lineOf(world, [first], {
      holdoutReference: `holdout:sha256:${"3".repeat(64)}`,
      timestamp: "2026-12-02T00:00:00.000Z",
    });
    expect(only(world, [first, fork], { pin })[0]?.code).toBe(HoldoutCode.Rollback);
    expect(
      only(world, [first, second], { pin: { minimumSequence: Number.NaN, minimumHead: "x" } })[0]
        ?.code,
    ).toBe(HoldoutCode.Rollback);
    expect(only(world, [first, second], { requirePin: true })).toEqual([
      {
        code: HoldoutCode.Unpinned,
        message:
          "[holdout.unpinned] the chain's head is pinned nowhere (AGBOSS_HOLDOUT_CHECKPOINT) and this run requires a pin (CI): a chain cut back would reset the budget",
      },
    ]);
    expect(verify(world, [first, second], { requirePin: true, pin }).ok).toBe(true);
    expect(verify(world, [first, second], { requirePin: false }).ok).toBe(true);
  });

  it("reads the checkpoint as <seq>:<recordId> and nothing else", () => {
    const id = `hr-${"a".repeat(32)}`;
    expect(holdoutCheckpointOf(`7:${id}`)).toEqual({ minimumSequence: 7, minimumHead: id });
    for (const bad of [
      "",
      "7",
      `7:${id}x`,
      `x7:${id}`,
      `-1:${id}`,
      `7:hr-${"a".repeat(31)}`,
      "1234567890123456:hr-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ])
      expect(Number.isNaN(holdoutCheckpointOf(bad).minimumSequence)).toBe(true);
  });
});

describe("#1468: the signers' lifecycle", () => {
  it("binds a retired custodian to the pinned head: its covered records verify, a backdated one appended after does not", () => {
    const world = worldOf();
    const first = lineOf(world, [], { timestamp: "2026-01-01T12:00:00.000Z" });
    const later = lineOf(world, [first], {
      holdoutReference: `holdout:sha256:${"2".repeat(64)}`,
      timestamp: "2026-01-15T00:00:00.000Z",
    });
    const retiring = new TestRegistry(world.approver);
    retiring.add(world.approver, world.custodian, SignerRole.Custodian);
    retiring.add(world.approver, world.attester, SignerRole.Attester);
    retiring.append(world.approver, {
      op: "retire",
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
      retiring.text,
      { genesisHash: retiring.genesisHash },
      "ssh-key",
    );
    const check = (lines: string[]) =>
      verifyHoldoutChain(`${lines.join("\n")}\n`, registry, { mode: "ssh-key", now: NOW });
    expect(registry.findings.filter((one) => one.severity === "error")).toEqual([]);
    const retired = (seq: number) => ({
      mode: "ssh-key" as const,
      now: NOW,
      pin: {
        minimumSequence: seq,
        minimumHead: JSON.parse(seq === 0 ? first : later).recordId as string,
      },
    });
    const verifyAt = (lines: string[], pin?: ReturnType<typeof retired>) =>
      verifyHoldoutChain(`${lines.join("\n")}\n`, registry, pin ?? { mode: "ssh-key", now: NOW });
    const refusal = (seq: number, message: string) => [
      { code: HoldoutCode.SignerRetired, seq, message: `[holdout.signer-retired] ${message}` },
    ];
    const words =
      "signed by a retired key past the pinned head: only the records the pin covers are its";
    // the pin covers the legitimate record: it verifies
    expect(verifyAt([first], retired(0)).ok).toBe(true);
    // a record appended after the pinned head is refused, backdated before the retirement or not
    expect(verifyAt([first, later], retired(0)).findings).toEqual(refusal(1, words));
    // no pin: nothing of a retired key counts
    expect(verifyAt([first]).findings).toEqual(refusal(0, words));
    expect(check([first]).findings).toEqual(refusal(0, words));
    // a pin that covers both
    expect(verifyAt([first, later], retired(1)).ok).toBe(true);
  });

  it("refuses a revoked custodian's records whatever their date", () => {
    const world = worldOf();
    const first = lineOf(world, [], { timestamp: "2026-01-01T12:00:00.000Z" });
    const revoking = new TestRegistry(world.approver);
    revoking.add(world.approver, world.custodian, SignerRole.Custodian);
    revoking.add(world.approver, world.attester, SignerRole.Attester);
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
    expect(registry.findings.filter((one) => one.severity === "error")).toEqual([]);
    const state = verifyHoldoutChain(`${first}\n`, registry, { mode: "ssh-key", now: NOW });
    expect(state.findings[0]?.code).toBe(HoldoutCode.SignerInactive);
  });

  it("holds the custodian to a hardware key and its touch under a hardware policy", () => {
    const hardware = worldOf("hardware");
    expect(verify(hardware, [lineOf(hardware, [])]).ok).toBe(true);
    const untouched = hardwareSigner("custodian", 0x00);
    const registry = new TestRegistry(hardware.approver);
    registry.add(hardware.approver, untouched, SignerRole.Custodian);
    const verified = verifyRegistry(
      registry.text,
      { genesisHash: registry.genesisHash },
      "hardware",
    );
    const world = { ...hardware, registry: verified, custodian: untouched };
    const state = verifyHoldoutChain(`${lineOf(world, [])}\n`, verified, {
      mode: "hardware",
      now: NOW,
    });
    expect(state.findings).toEqual([
      {
        code: HoldoutCode.Signature,
        seq: 0,
        message: "[holdout.signature-invalid] the signature does not verify",
      },
    ]);
  });

  it("refuses a software custodian under a hardware policy, and takes it under ssh-key", () => {
    const soft = worldOf("ssh-key");
    const line = lineOf(soft, []);
    expect(verifyHoldoutChain(`${line}\n`, soft.registry, { mode: "ssh-key", now: NOW }).ok).toBe(
      true,
    );
    const state = verifyHoldoutChain(`${line}\n`, soft.registry, { mode: "hardware", now: NOW });
    expect(state.findings).toEqual([
      {
        code: HoldoutCode.SignatureLevel,
        seq: 0,
        message:
          "[holdout.signature-level] the custodian signed with a software key; the policy requires a hardware key",
      },
    ]);
  });

  it("does not hold the attester to a hardware key: CI has none", () => {
    const hardware = worldOf("hardware");
    const first = lineOf(hardware, []);
    const open = lineOf(
      hardware,
      [first],
      { timestamp: "2026-12-02T00:00:00.000Z" },
      { by: hardware.attester, kind: "query" },
    );
    expect(verify(hardware, [first, open]).ok).toBe(true);
  });
});
