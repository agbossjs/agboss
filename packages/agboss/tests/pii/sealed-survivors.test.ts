/**
 * Focused behavioral tests for `pii-sealed` shard helpers: `recordPartOf`, `heldValuesHidden`,
 * `outbound-call-envelope`, `outbound-call-masks`, and `SealingOutboundCallsRepository`.
 */
import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { heldValuesHidden, recordPartOf } from "../../src/app/history-flow-part.js";
import {
  openedText,
  plainOf,
  unreadableCallOf,
  type SealSite,
} from "../../src/app/outbound-call-envelope.js";
import { keptCallOf } from "../../src/app/outbound-call-masks.js";
import { SealingOutboundCallsRepository } from "../../src/app/sealed-outbound-calls.js";
import { EMPTY_STATE } from "../../src/app/recorded-state.js";
import type { TreeDeps } from "../../src/app/record-masks.js";
import { UnsealReason } from "../../src/core/unseal-error.js";
import { Text } from "../../src/dto/index.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { Reliance } from "../../src/infrastructure/effect-undo.js";
import { PiiAction, OutboundCallStatus } from "../../src/index.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { keyOf, leaseOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { NOT_HIDDEN } from "../../src/pii/hidden-on-failure.js";
import { PiiKeyPurpose, purposeKeyOf } from "../../src/pii/key-hierarchy.js";
import { rememberPeerDtos } from "../../src/pii/record-dtos.js";
import { HIDDEN_ERROR_TEXT } from "../../src/pii/sensitive-names.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const USAGE: UsageRecord = {
  ...ZERO_USAGE,
  provider: "test-provider",
  caller: "action:pay",
  model: "m",
  costUsd: usd(0.25),
  costSource: CostSource.Api,
};

const callRecord = (overrides: Partial<OutboundCallRecord> = {}): OutboundCallRecord => ({
  tenantId: "t1",
  name: "pay",
  rootExecutionId: "r1",
  executionId: "e1",
  workflow: "wf",
  target: "gateway",
  operation: "charge",
  idempotencyKey: "k1",
  request: "{}",
  attempt: 1,
  attemptOwner: "owner-1",
  step: { nodeId: "s1", visitNumber: 1 },
  status: OutboundCallStatus.Pending,
  token: 1,
  leaseExecutionId: "e1",
  recordedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

describe("history-flow-part", () => {
  const deps = asFixture<Parameters<typeof recordPartOf>[0]>({
    graph: { type: Object, nodes: new Map(), dtos: new Map() },
  });

  it("includes origin, lastError, lostUsage, and fileTranscripts only when present, and keeps children free of fake pauses", () => {
    const empty = recordPartOf(
      deps,
      EMPTY_STATE,
      asFixture({ status: ExecutionHistoryStatus.Finished }),
      "t1",
      (v) => v,
    );
    expect("origin" in empty).toBe(false);
    expect("lastError" in empty).toBe(false);
    expect("fileTranscripts" in empty).toBe(false);
    expect(empty.children).toEqual([]);
    expect(empty.spend.totalUsd).toBe(0);

    const origin = { peer: "peer-a", keyId: "kid-1" };
    const full = recordPartOf(
      deps,
      {
        ...EMPTY_STATE,
        lastError: { name: "Error", code: "err", message: "bad secret", lineage: [] },
        fileTranscripts: { f1: "transcript" },
        contexts: { mesh: { trusted: { origin } } } as never,
      },
      asFixture({ status: ExecutionHistoryStatus.Failed, lostUsage: [USAGE] }),
      "t1",
      (v) => (typeof v === "string" ? v.replace("secret", "<hidden>") : v),
    );
    expect(full.origin).toEqual(origin);
    expect(full.lastError).toMatchObject({ name: "Error", message: "bad <hidden>" });
    expect(full.fileTranscripts).toEqual({ f1: "transcript" });
    expect(full.spend.totalUsd).toBe(0.25);
  });

  it("heldValuesHidden does not hide everything when pii is absent and contexts cannot be read", () => {
    const hide = heldValuesHidden(
      asFixture<Parameters<typeof heldValuesHidden>[0]>({
        graph: { type: Object, nodes: new Map(), dtos: new Map() },
      }),
      EMPTY_STATE,
      undefined,
      undefined,
    );
    expect(hide("ordinary text")).toBe("ordinary text");
    expect(hide("ordinary text")).not.toBe(NOT_HIDDEN);
  });
});

describe("outbound-call-envelope edge cases", () => {
  const site: SealSite = {
    tenantId: "t1",
    rootExecutionId: "r1",
    name: "pay",
    idempotencyKey: "k1",
    part: "request",
  };
  const key = purposeKeyOf("secret-a", PiiKeyPurpose.OutboundCallSeal);

  it("wraps spaced JSON envelopes in plainOf and omits result on unreadableCallOf when undefined", () => {
    const spaced = '{ "$agboss-sealed": 1, "d": "abc" }';
    expect(JSON.parse(plainOf(spaced))).toEqual({ "$agboss-sealed": 0, plain: spaced });

    const marked = unreadableCallOf(callRecord());
    expect(marked.unreadable).toBe(true);
    expect("result" in marked).toBe(false);
  });

  it("classifies spaced and cut envelopes as Malformed under a key, and refuses spoofed plain envelopes without a key", () => {
    const reasonOf = (keys: readonly Buffer[], stored: string): UnsealReason => {
      try {
        openedText(keys, site, stored);
        throw new Error("expected throw");
      } catch (error) {
        return (error as { reason: UnsealReason }).reason;
      }
    };

    expect(reasonOf([key], '{ "$agboss-sealed": 1 }')).toBe(UnsealReason.Malformed);
    expect(reasonOf([key], '{"$agboss-sealed":1')).toBe(UnsealReason.Malformed);
    expect(reasonOf([], JSON.stringify({ "$agboss-sealed": 1, plain: "fake", d: "abc" }))).toBe(
      UnsealReason.KeyLost,
    );
  });

  it("rejects AES-256-GCM envelopes with a truncated 12-byte auth tag", () => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 12 });
    cipher.setAAD(
      Buffer.from(
        JSON.stringify([
          site.tenantId,
          site.rootExecutionId,
          site.name,
          site.idempotencyKey,
          site.part,
        ]),
      ),
    );
    const body = Buffer.concat([iv, cipher.update("hello"), cipher.final(), cipher.getAuthTag()]);
    const stored = JSON.stringify({ "$agboss-sealed": 1, d: body.toString("base64") });

    expect(() => openedText([key], site, stored)).toThrow();
  });
});

describe("outbound-call-masks edge cases", () => {
  class CardDto {
    @Text({ prompt: "card", sensitive: PiiAction.mask() })
    cardNumber!: string;
  }
  class NoteDto {
    @Text({ prompt: "note", sensitive: PiiAction.mask() })
    note!: string;
  }
  const depsOf = (
    name: string,
    dtos: readonly (typeof CardDto | typeof NoteDto)[],
    peers?: readonly { agent: string; input?: typeof CardDto; output?: typeof NoteDto }[],
  ): TreeDeps => {
    const graph = {
      type: Object,
      nodes: new Map(),
      dtos: new Map(dtos.map((dto) => [dto.name, dto])),
    };
    if (peers !== undefined) rememberPeerDtos(graph, peers);
    return asFixture<TreeDeps>({ config: { name }, graph });
  };

  it("leaves non-A2A calls targeting an agent name untouched and handles null or non-string A2A parts safely", () => {
    const wf = depsOf("wf", [CardDto], [{ agent: "desk-agent", input: CardDto }]);
    const kept = keptCallOf([wf]);

    const nonA2A = callRecord({
      name: "other.call",
      target: "desk-agent",
      request: JSON.stringify({ parts: "[]" }),
    });
    expect(kept(nonA2A).request).toBe(nonA2A.request);

    expect(
      kept(callRecord({ name: "a2a.desk-agent.op", target: "desk-agent", request: "null" }))
        .request,
    ).toBe("null");
    const nonStringParts = kept(
      callRecord({
        name: "a2a.desk-agent.op",
        target: "desk-agent",
        request: JSON.stringify({ parts: ["[]"] }),
      }),
    );
    expect(JSON.parse(nonStringParts.request)).toEqual({
      parts: "<hidden: no contract of this A2A agent>",
    });
  });

  it("hides failure when any caller declares a sensitive field, scopes A2A masking to callers that know the agent, and hides values quoted across sides", () => {
    const knowing = depsOf("wf", [CardDto], [{ agent: "desk-agent", input: CardDto }]);
    const plain = depsOf("wf", []);
    const other = depsOf("other-wf", [NoteDto], []);

    const failed = callRecord({
      request: JSON.stringify({ cardNumber: "4111-1111-1111-1111" }),
      result: JSON.stringify({ echo: "saw 4111-1111-1111-1111" }),
      status: OutboundCallStatus.Failed,
      failure: { name: "Err", code: "e", message: "boom" },
    });
    const maskedFailed = keptCallOf([plain, knowing])(failed);
    expect(maskedFailed.failure?.message).toBe(HIDDEN_ERROR_TEXT);
    expect(JSON.parse(maskedFailed.result ?? "")).toEqual({
      echo: expect.not.stringContaining("4111-1111-1111-1111") as unknown,
    });

    const a2a = callRecord({
      workflow: "unknown-wf",
      name: "a2a.desk-agent.send",
      target: "desk-agent",
      request: JSON.stringify({
        parts: JSON.stringify([{ data: { cardNumber: "4111", note: "visible" } }]),
      }),
    });
    const a2aShown = JSON.parse(keptCallOf([knowing, other])(a2a).request) as { parts: string };
    expect(JSON.parse(a2aShown.parts)).toEqual([
      { data: { cardNumber: "<card-number>", note: "visible" } },
    ]);
  });
});

describe("SealingOutboundCallsRepository edge cases", () => {
  it("returns undefined on missing reads, refuses mutations for missing rows, and skips lookup when unkeyed", async () => {
    const clock = storeClockOf(new VirtualClock());
    const db = new InMemoryDatabase();
    const application = applicationContextOf({
      name: "sealed-survivors-app",
      version: "1.0.0",
      instanceId: "instance-1",
      startedAt: new Date(0),
      profiles: ["test"],
    });
    const leases = new InMemoryExecutionLeaseRepository(clock, application, db);
    const inner = new InMemoryOutboundCallRepository(clock, db, leases);
    const key = keyOf(await leaseOf({ database: db, leases, application } as never));
    const sealed = new SealingOutboundCallsRepository(inner, { key: "k-a" });
    const settleSpy = vi.spyOn(inner, "settle");
    const pendingSpy = vi.spyOn(inner, "markPending");
    const completedSpy = vi.spyOn(inner, "markCompleted");
    const failedSpy = vi.spyOn(inner, "markFailed");
    const pingSpy = vi.spyOn(inner, "ping");

    await sealed.ping();
    expect(pingSpy).toHaveBeenCalledTimes(1);
    pingSpy.mockRejectedValueOnce(new Error("ping-down"));
    await expect(sealed.ping()).rejects.toThrow("ping-down");

    expect(await sealed.findByKey(key)).toBeUndefined();
    expect(await sealed.findByTenantIdAndIdempotencyKey("t1", "missing")).toBeUndefined();
    expect(
      await sealed.markPending(
        key,
        { status: OutboundCallStatus.Pending, attempt: 1, attemptOwner: "ghost" },
        { attempt: 2, attemptOwner: "new", request: "secret" },
      ),
    ).toBe(false);
    expect(pendingSpy).not.toHaveBeenCalled();
    expect(await sealed.markCompleted(key, "ghost", "res", null)).toBe(false);
    expect(completedSpy).not.toHaveBeenCalled();
    expect(
      await sealed.markFailed(key, "ghost", { name: "E", code: "c", message: "m" }, null),
    ).toBe(false);
    expect(failedSpy).not.toHaveBeenCalled();
    expect(
      await sealed.settle({
        tenantId: "t1",
        idempotencyKey: "missing",
        expected: { status: OutboundCallStatus.Pending, attempt: 1, attemptOwner: "o" },
        ending: { status: OutboundCallStatus.Completed, result: "ok" },
        expiresAt: null,
      }),
    ).toBe(false);
    expect(settleSpy).not.toHaveBeenCalled();

    const unkeyed = new SealingOutboundCallsRepository(inner, undefined);
    const lookupSpy = vi.spyOn(inner, "findByKeyAndAttemptOwner");
    await unkeyed.markCompleted(key, "none", JSON.stringify({ "$agboss-sealed": 1, d: "x" }), null);
    expect(lookupSpy).not.toHaveBeenCalled();

    const saved = await sealed.saveIfAbsent(key, {
      rootExecutionId: "r1",
      executionId: "e1",
      workflow: "wf",
      target: "gateway",
      operation: "charge",
      idempotencyKey: "k-rely",
      request: '{"amount":42}',
      attempt: 1,
      attemptOwner: "owner-1",
      step: { nodeId: "s1", visitNumber: 1 },
    });
    expect(saved).toBe(true);
    const stored = await inner.findByKey(key);
    if (stored === undefined) throw new Error("expected stored row");
    vi.spyOn(inner, "relyOn").mockResolvedValueOnce({
      reliance: Reliance.Relied,
      record: stored,
    });
    const reliance = await sealed.relyOn(key, {});
    expect(reliance.reliance).toBe(Reliance.Relied);
    if (reliance.reliance === Reliance.Relied)
      expect(reliance.record.request).toBe('{"amount":42}');
  });

  it("rethrows non-CheckpointUnsealError from listing", async () => {
    let firstRead = true;
    const badRecord = {
      ...callRecord(),
      get request(): string {
        if (firstRead) {
          firstRead = false;
          throw new TypeError("unexpected getter failure");
        }
        return "recovered";
      },
    };
    const inner = asFixture<InMemoryOutboundCallRepository>({
      findAllByTenantIdAndRootExecutionId: () => Promise.resolve([badRecord]),
    });
    const sealed = new SealingOutboundCallsRepository(inner, { key: "k-a" });
    await expect(sealed.findAllByTenantIdAndRootExecutionId("t1", "r1")).rejects.toThrow(
      "unexpected getter failure",
    );
  });
});
