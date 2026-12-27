/** #1621, security: which approvals lie before a step, and which contexts a fork is given, on records made by hand. */
import { describe, expect, it } from "vitest";
import type { BuiltApp } from "../../../src/app/create-app.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { approvalsBefore } from "../../../src/app/fork-approvals.js";
import { checkContexts, contextsOf } from "../../../src/app/fork-contexts.js";
import type { ForkGraph } from "../../../src/app/fork-types.js";
import {
  assertKept,
  assertUpToDate,
  vouchedOf,
  type ErasureMarks,
} from "../../../src/app/fork-trust.js";
import {
  environmentNameOf,
  sealOfRecord,
  vouchedRecordOf,
  type ExportedExecutionRecord,
} from "../../../src/infrastructure/record-seal.js";
import { purposeKeyOf, PiiKeyPurpose } from "../../../src/pii/key-hierarchy.js";
import { CostReport } from "../../../src/finops/usage.js";
import { PauseResolution } from "../../../src/infrastructure/pause-record.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { asFixture } from "../../helpers/as-fixture.js";

const step = (nodeId: string, visitNumber = 1) => ({ step: { nodeId, visitNumber } });
const pause = (executionId: string, nodeId: string, visitNumber = 1) => ({
  executionId,
  ...step(nodeId, visitNumber),
});
const child = (executionId: string, nodeId: string, children: readonly unknown[] = []) => ({
  executionId,
  launchedBy: { nodeId, visitNumber: 1 },
  children,
});
const recordOf = (more: object): ExecutionHistoryRecord =>
  asFixture<ExecutionHistoryRecord>({
    executionId: "root",
    steps: [step("start"), step("agent"), step("sub"), step("agent", 2), step("last")],
    pauses: [],
    children: [child("c0", "sub")],
    ...more,
  });
const declaring = (kind: ComponentKind) => ({ declaration: { kind } });
/** `start`, `agent`, `sub` (a child workflow), `last` on the main path; `branch` runs only in a launch, `task` asks a person. */
const GRAPH = asFixture<ForkGraph>({
  nodes: new Map([
    ...["start", "agent", "last", "branch"].map(
      (id) => [id, declaring(ComponentKind.Agent)] as const,
    ),
    ["sub", declaring(ComponentKind.Workflow)],
    ["task", declaring(ComponentKind.ExternalTask)],
  ]),
  branchNodes: new Set(["branch"]),
  launches: [],
});
const before = (record: ExecutionHistoryRecord, index: number) =>
  approvalsBefore(record, GRAPH, index);

describe("the approvals before a step", () => {
  it("in a loop are the visits that asked and ended before it, each once, in the order they ran", () => {
    const record = recordOf({
      pauses: [pause("root", "agent", 2), pause("root", "agent"), pause("root", "agent")],
    });

    expect(before(record, 1)).toEqual([]);
    expect(before(record, 2)).toEqual(["agent:1"]);
    expect(before(record, 3)).toEqual(["agent:1"]);
    expect(before(record, 5)).toEqual(["agent:1", "agent:2"]);
  });

  it("in a child, at any depth, are the step's that launched the child", () => {
    const record = recordOf({
      children: [child("c1", "sub", [child("c2", "inner")])],
      pauses: [pause("c2", "agent")],
    });

    expect(before(record, 2)).toEqual([]);
    expect(before(record, 3)).toEqual(["sub:1"]);
  });

  it("in a parallel branch are the launch's: a branch cannot be forked from", () => {
    const record = recordOf({
      steps: [step("start"), step("agent"), step("branch"), step("last")],
      pauses: [pause("root", "branch")],
    });

    expect(before(record, 1)).toEqual([]);
    expect(before(record, 3)).toEqual(["agent:1"]);
  });

  it.each(Object.values(PauseResolution))("count however they ended: %s", (resolution) => {
    const record = recordOf({ pauses: [{ ...pause("root", "agent"), resolution }] });

    expect(before(record, 3)).toEqual(["agent:1"]);
  });

  it("count an external task whose pause was not kept", () => {
    const record = recordOf({ steps: [step("start"), step("task"), step("last")] });

    expect(before(record, 1)).toEqual([]);
    expect(before(record, 2)).toEqual(["task:1"]);
  });

  it("count a child workflow whose execution the record does not have: it may have asked", () => {
    expect(before(recordOf({ children: [] }), 2)).toEqual([]);
    expect(before(recordOf({ children: [] }), 3)).toEqual(["sub:1"]);
  });

  it("not of the step the source still rests at: a fork from it asks again", () => {
    expect(before(recordOf({ pauses: [pause("root", "last", 2)] }), 5)).toEqual([]);
  });

  it("the record cannot place count for every launch before the step, and for no other step", () => {
    const steps = [
      step("start"),
      { ...step("agent"), decision: "launch:branch" },
      step("sub"),
      step("last"),
    ];
    for (const unplaced of [pause("lost", "agent"), pause("root", "branch")]) {
      const record = recordOf({ steps, pauses: [unplaced] });
      expect(before(record, 1)).toEqual([]);
      expect(before(record, 2)).toEqual(["agent:1"]);
      expect(before(record, 4)).toEqual(["agent:1", "sub:1"]);
    }
    expect(before(recordOf({ steps }), 4)).toEqual([]);
  });
});

describe("the marks of an erasure", () => {
  const tree = (rootExecutionId: string, isErased: boolean) => ({ rootExecutionId, isErased });
  const of = (executionId: string) => ({ tenantId: "t", threadId: "th", executionId });
  const asked: unknown[] = [];
  const marksOf = (...pages: readonly (readonly object[])[]) =>
    asFixture<ErasureMarks>({
      treesOfScope: (scope: object, { after }: { readonly after?: string }) => {
        asked.push({ ...scope, after });
        const at = Number(after ?? 0);
        return Promise.resolve({
          items: pages[at] ?? [],
          ...(at + 1 < pages.length ? { next: String(at + 1) } : {}),
        });
      },
    });

  it("are read once for all the records, over every page of the thread", async () => {
    asked.length = 0;
    const marks = marksOf([tree("a", false)], [tree("b", true)]);

    await expect(assertUpToDate(marks, [of("a"), of("b")], false)).rejects.toMatchObject({
      kind: "outdated-export",
      executionId: "b",
    });
    expect(asked).toEqual([
      { kind: "thread", tenantId: "t", threadId: "th", after: undefined },
      { kind: "thread", tenantId: "t", threadId: "th", after: "1" },
    ]);
  });

  it("refuse an unknown execution for a live fork only, and a kept source only when it is erased itself", async () => {
    const marks = marksOf([tree("a", false), tree("other", true)]);

    await assertUpToDate(marks, [of("a"), of("unknown")], false);
    await expect(assertUpToDate(marks, [of("a"), of("unknown")], true)).rejects.toMatchObject({
      executionId: "unknown",
    });
    await assertUpToDate(marks, [of("a")], true);
    await assertKept(marks, of("a"));
    await assertKept(marks, of("unknown"));
    await expect(assertKept(marks, of("other"))).rejects.toMatchObject({
      name: "ForkError.SourceNotFound",
      code: "fork.source-not-found",
      executionId: "other",
    });
  });

  it("that cannot be read refuse the fork", async () => {
    const marks = asFixture<ErasureMarks>({
      treesOfScope: () => Promise.reject(new Error("down")),
    });

    await expect(assertUpToDate(marks, [of("a")], false)).rejects.toThrow("down");
  });
});

describe("the contexts of a fork", () => {
  const record = recordOf({
    contexts: {
      tenant: { tenantId: "t", weight: 9, plan: "gold" },
      execution: { locale: "de", channel: "web" },
    },
  });
  const KEPT = { record, isVouched: true };
  const request = { executionId: "root", fromStep: "agent" };

  it("of a live one are the caller's alone", () => {
    const live = { ...request, dryRun: false } as const;

    expect(() => {
      checkContexts(live, "t");
    }).not.toThrow();
    expect(() => {
      checkContexts({ ...live, tenant: { tenantId: "t" } }, "t");
    }).not.toThrow();
    expect(() => {
      checkContexts({ ...live, tenant: { tenantId: "other" } }, "t");
    }).toThrow(/tenant\.tenantId/);
    expect(contextsOf(live, KEPT, "t")).toEqual({ tenant: { tenantId: "t" }, execution: {} });
    expect(
      contextsOf({ ...live, tenant: { weight: 2 }, execution: { locale: "fr" } }, KEPT, "t"),
    ).toEqual({ tenant: { tenantId: "t", weight: 2 }, execution: { locale: "fr" } });
  });

  it("of a dry one on a record nobody vouches for are the caller's alone too", () => {
    expect(
      contextsOf({ ...request, tenant: { plan: "free" } }, { record, isVouched: false }, "t"),
    ).toEqual({
      tenant: { tenantId: "t", plan: "free" },
      execution: {},
    });
  });

  it("of a dry one are the record's where the caller gives none, its weight never", () => {
    expect(contextsOf(request, KEPT, "t")).toEqual({
      tenant: { tenantId: "t", plan: "gold" },
      execution: { locale: "de", channel: "web" },
    });
    expect(
      contextsOf(
        { ...request, tenant: { weight: 2, plan: "free" }, execution: { locale: "fr" } },
        KEPT,
        "t",
      ),
    ).toEqual({
      tenant: { tenantId: "t", weight: 2, plan: "free" },
      execution: { locale: "fr", channel: "web" },
    });
  });
});

const SCOPE = { environment: "base", ownerId: undefined };

/** A whole record, as small as its reader takes it. */
const HEADER = {
  executionId: "root",
  rootExecutionId: "root",
  threadId: "th",
  tenantId: "t",
  application: { name: "a", version: "1", instanceId: "i" },
  workflow: { name: "w", version: "1", startedVersion: "1", configHash: "h" },
  status: "finished",
  startedAt: "2026-01-01T00:00:00.000Z",
  start: { name: "start", kind: ComponentKind.WorkflowStart },
  input: null,
  contexts: { tenant: {}, execution: {} },
  feedback: [],
  anomalies: [],
  children: [],
  spend: CostReport.empty(),
  ...{ path: [], scope: [], outdatedValues: [], pauses: [], compensations: [] },
  ...{ toolCalls: [], retrievals: [], steps: [] },
};

describe("a seal", () => {
  const RECORD = asFixture<ExecutionHistoryRecord>(HEADER);
  const sealed = { ...RECORD, seal: sealOfRecord(RECORD, "old", SCOPE) };

  it("made under the key the application rotates from still vouches; under one before that, no more", () => {
    expect(vouchedRecordOf(sealed, { key: "old" }, SCOPE)?.executionId).toBe("root");
    expect(vouchedRecordOf(sealed, { key: "new", previousKey: "old" }, SCOPE)?.executionId).toBe(
      "root",
    );
    expect(vouchedRecordOf(sealed, { key: "newer", previousKey: "new" }, SCOPE)).toBeUndefined();
    expect(vouchedRecordOf(sealed, { key: "new" }, SCOPE)).toBeUndefined();
  });

  it("vouches in the environment and for the owner it was made for alone: the file names neither", () => {
    const own = { environment: "prod+eu", ownerId: "ann" };
    const bound = { ...RECORD, seal: sealOfRecord(RECORD, "old", own) };
    const keys = { key: "old" };

    expect(environmentNameOf(["prod", "eu"])).toBe(own.environment);
    expect(environmentNameOf([])).toBe("base");
    expect(vouchedRecordOf(bound, keys, own)).toBeDefined();
    for (const other of [{ environment: "base" }, { ownerId: "bob" }, { ownerId: undefined }])
      expect(vouchedRecordOf(bound, keys, { ...own, ...other })).toBeUndefined();
    expect(JSON.stringify(bound)).not.toMatch(/ann|prod/);
  });

  it("vouches for the same values in another order of keys, and for no field it does not know", () => {
    const turned = Object.fromEntries(Object.entries(sealed).reverse());
    const vouched = vouchedRecordOf(
      asFixture<ExportedExecutionRecord>({ ...turned, extra: "claimed" }),
      { key: "old" },
      SCOPE,
    );

    expect(vouched).toBeDefined();
    expect(vouched).not.toHaveProperty("extra");
    expect(vouched).not.toHaveProperty("seal");
  });

  it("is taken by the application that made it alone, with a secret and a name to compare", () => {
    const appOf = (pii: object | undefined, name?: string): readonly BuiltApp[] => [
      asFixture<BuiltApp>({
        deps: { pii, contexts: name && { application: { name, profiles: [] } } },
      }),
    ];
    const pii = { fieldKey: "old", isInstanceKey: false };

    expect(vouchedOf(appOf(pii, "a"), sealed, undefined)?.executionId).toBe("root");
    for (const app of [
      appOf(pii, "b"),
      appOf(pii),
      appOf({ ...pii, isInstanceKey: true }, "a"),
      appOf(undefined, "a"),
      [],
    ])
      expect(vouchedOf(app, sealed, undefined)).toBeUndefined();
  });

  it("is none for what is no whole record", () => {
    const broken = asFixture<ExecutionHistoryRecord>({ executionId: "root" });
    expect(sealOfRecord(broken, "old", SCOPE)).toBeUndefined();
    expect(vouchedRecordOf({ ...broken, seal: "00" }, { key: "old" }, SCOPE)).toBeUndefined();
  });
});

it("the seal's key is its own: no other purpose's", () => {
  const keys = Object.values(PiiKeyPurpose).map((purpose) =>
    purposeKeyOf("root", purpose).toString("hex"),
  );
  expect(PiiKeyPurpose.RecordSeal).toBe("agboss/history/record-seal/v1");
  expect(new Set(keys).size).toBe(keys.length);
});
