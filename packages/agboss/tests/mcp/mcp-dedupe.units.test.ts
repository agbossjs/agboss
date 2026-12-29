/**
 * #1366 (shard once-mesh) — a trusted MCP call runs once (#398 PR 2b): `dedupedMcpCall` keeps it by
 * (tenant, peer, call id), answers a repeat from the store, answers one that comes while the first
 * still runs with `mesh.request-in-progress`, and forgets a call that threw. Each rule on its own, with
 * a store that says what it was asked.
 */
import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { seconds } from "../../src/units/index.js";
import type { App } from "../../src/app/types.js";
import {
  InMemoryMeshRequestRepository,
  MeshRequestRepository,
  type MeshRequestKey,
  type MeshRequestRecord,
} from "../../src/infrastructure/mesh-request.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { dedupedMcpCall, type McpDedupeCall } from "../../src/mcp/mcp-dedupe.js";
import { guarded } from "../../src/mcp/mcp-service-helpers.js";
import { rememberMeshSettings } from "../../src/mesh/mesh-settings.js";
import { MESH_REFUSAL_TEXT, MeshRefusalCode } from "../../src/mesh/mesh-verification.js";
import { VirtualClock } from "../../src/testing/index.js";

const NOW = new Date("2026-11-20T10:00:00.000Z");

/** A store that lists each operation it was asked, with the key. */
class ListedRequests extends InMemoryMeshRequestRepository {
  readonly asked: string[] = [];
  readonly saved: MeshRequestRecord[] = [];

  constructor() {
    super(new InMemoryDatabase());
  }

  override saveIfAbsent(record: MeshRequestRecord): Promise<boolean> {
    this.asked.push("saveIfAbsent");
    this.saved.push(record);
    return super.saveIfAbsent(record);
  }

  override findByKey(key: MeshRequestKey) {
    this.asked.push("findByKey");
    return super.findByKey(key);
  }

  override saveResponse(key: MeshRequestKey, attemptId: string, response: unknown) {
    this.asked.push("saveResponse");
    return super.saveResponse(key, attemptId, response);
  }

  override deleteByKey(key: MeshRequestKey, attemptId: string) {
    this.asked.push("deleteByKey");
    return super.deleteByKey(key, attemptId);
  }
}

function appOf(
  requests: MeshRequestRepository,
  hasSettings = true,
  clock = new VirtualClock(NOW),
): App {
  const app = {
    resolve: (type: unknown) => {
      if (type !== MeshRequestRepository) throw new Error("only the request store is resolved");
      return requests;
    },
  };
  rememberMeshSettings(app, () =>
    hasSettings ? ({ clock, idempotencyRetention: 60_000 } as never) : undefined,
  );
  return app as never;
}

/** The request hash the store keeps for `TRUSTED`: read off a call run on a scratch store. */
async function hashOfTrusted(): Promise<string> {
  const scratch = new ListedRequests();
  await dedupedMcpCall(appOf(scratch), TRUSTED, () => Promise.resolve(result("x")));
  const kept = await scratch.findByKey({
    tenantId: "acme",
    peer: "orders-app",
    idempotencyKey: "c-1",
  });
  return kept?.requestHash ?? "";
}

const TRUSTED: McpDedupeCall = {
  tool: "order-status-tool",
  args: { orderId: "7" },
  peer: "orders-app",
  callId: "c-1",
  tenantId: "acme",
};
const result = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

/** A run that counts itself and answers `text`. */
const counting = (text = "paid") => {
  const runs = { count: 0 };
  return {
    runs,
    run: () => {
      runs.count += 1;
      return Promise.resolve(result(`${text} ${String(runs.count)}`));
    },
  };
};

describe("#1366: a trusted MCP call runs once", () => {
  it("keeps the call before it runs, then its result, dated by the application's clock; the caller gets the result", async () => {
    const requests = new ListedRequests();
    const { run, runs } = counting();

    const first = await dedupedMcpCall(appOf(requests), TRUSTED, run);

    expect(first).toEqual(result("paid 1"));
    expect(runs.count).toBe(1);
    expect(requests.asked).toEqual(["saveIfAbsent", "saveResponse"]);
    expect(requests.saved).toEqual([
      {
        tenantId: "acme",
        peer: "orders-app",
        idempotencyKey: "c-1",
        tool: "order-status-tool",
        requestHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as unknown,
        attemptId: expect.any(String) as unknown,
        createdAt: NOW.toISOString(),
        expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
        lockedUntil: new Date(NOW.getTime() + 30_000).toISOString(),
      },
    ]);
    expect(
      await requests.findByKey({ tenantId: "acme", peer: "orders-app", idempotencyKey: "c-1" }),
    ).toMatchObject({ response: result("paid 1") });
  });

  it("#1410 L4: two owners of one peer and tenant do not share a slot; a peer's own owner keeps the plain key", async () => {
    const requests = new ListedRequests();
    const app = appOf(requests);
    const { run, runs } = counting();

    await dedupedMcpCall(app, { ...TRUSTED, ownerId: "mesh:orders-app" }, run);
    await dedupedMcpCall(app, { ...TRUSTED, ownerId: "dana" }, run);
    await dedupedMcpCall(app, { ...TRUSTED, ownerId: "eve" }, run);
    await dedupedMcpCall(app, { ...TRUSTED, ownerId: "dana" }, run);
    // a call id shaped like an owner's key is no way into it
    await dedupedMcpCall(app, { ...TRUSTED, callId: requests.saved[1]?.idempotencyKey }, run);

    expect(runs.count).toBe(4);
    expect(requests.saved[0]?.idempotencyKey).toBe("c-1");
    const keys = requests.saved.map((record) => record.idempotencyKey);
    expect(new Set(keys).size).toBe(4); // dana's repeat shares her slot
  });

  it("answers a repeat with the kept result, and runs nothing again", async () => {
    const requests = new ListedRequests();
    const app = appOf(requests);
    const { run, runs } = counting();

    const first = await dedupedMcpCall(app, TRUSTED, run);
    const second = await dedupedMcpCall(app, TRUSTED, run);
    const third = await dedupedMcpCall(app, TRUSTED, run);

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(runs.count).toBe(1);
  });

  it("refuses a repeat of the key that asks another tool or other arguments: mesh.idempotency-key-reused, and runs nothing", async () => {
    const app = appOf(new ListedRequests());
    const { run, runs } = counting();
    await dedupedMcpCall(app, TRUSTED, run);

    const otherArgs = await dedupedMcpCall(app, { ...TRUSTED, args: { orderId: "8" } }, run);
    const otherTool = await dedupedMcpCall(app, { ...TRUSTED, tool: "refund-tool" }, run);
    const sameAgain = await dedupedMcpCall(app, { ...TRUSTED, args: { orderId: "7" } }, run);

    for (const refused of [otherArgs, otherTool])
      expect(refused).toMatchObject({
        isError: true,
        _meta: { "agboss.dev/error": { code: "mesh.idempotency-key-reused" } },
      });
    expect(sameAgain).toEqual(result("paid 1"));
    expect(runs.count).toBe(1);
  });

  it("a long handler that keeps renewing its lease is never reclaimed: a repeat meets in-progress, runs nothing", async () => {
    const requests = new ListedRequests();
    const clock = new VirtualClock(NOW);
    const app = appOf(requests, true, clock);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = counting();
    const first = dedupedMcpCall(app, TRUSTED, async () => {
      await held;
      return slow.run();
    });
    await clock.advance(seconds(100)); // far past one lease: the handler renewed it each time

    const repeat = await dedupedMcpCall(app, TRUSTED, counting("again").run);
    release();
    await first;

    expect(repeat).toMatchObject({
      _meta: { "agboss.dev/error": { code: "mesh.request-in-progress" } },
    });
    expect(slow.runs.count).toBe(1);
  });

  it("a dead handler's request is taken over once its lease lapsed, and its late answer writes nothing", async () => {
    const requests = new ListedRequests();
    const clock = new VirtualClock(NOW);
    const app = appOf(requests, true, clock);
    const key = { tenantId: "acme", peer: "orders-app", idempotencyKey: "c-1" };
    // a handler that took the request and died: its attempt never renews
    await requests.saveIfAbsent({
      ...key,
      tool: TRUSTED.tool,
      requestHash: await hashOfTrusted(),
      attemptId: "dead-attempt",
      createdAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      lockedUntil: new Date(NOW.getTime() + 30_000).toISOString(),
    });
    const inside = await dedupedMcpCall(app, TRUSTED, counting().run);
    await clock.advance(seconds(31));
    const mine = counting("taken over");

    const taken = await dedupedMcpCall(app, TRUSTED, mine.run);
    const lateAnswer = await requests.saveResponse(key, "dead-attempt", result("stale"));

    expect(inside).toMatchObject({
      _meta: { "agboss.dev/error": { code: "mesh.request-in-progress" } },
    });
    expect(taken).toEqual(result("taken over 1"));
    expect(lateAnswer).toBe(false);
    expect((await requests.findByKey(key))?.response).toEqual(result("taken over 1"));
  });

  it("answers a repeat while the first still runs: mesh.request-in-progress, and runs nothing", async () => {
    const requests = new ListedRequests();
    const app = appOf(requests);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = counting();
    const first = dedupedMcpCall(app, TRUSTED, async () => {
      await held;
      return slow.run();
    });
    await Promise.resolve();
    await Promise.resolve();

    const repeat = await dedupedMcpCall(app, TRUSTED, slow.run);

    const code = MeshRefusalCode.RequestInProgress;
    expect(repeat).toEqual({
      content: [{ type: "text", text: `Error: ${MESH_REFUSAL_TEXT[code]}` }],
      isError: true,
      _meta: {
        "agboss.dev/error": { code: "mesh.request-in-progress", error: MESH_REFUSAL_TEXT[code] },
      },
    });
    expect(slow.runs.count).toBe(0);
    release();
    expect(await first).toEqual(result("paid 1"));
    expect(requests.asked.filter((asked) => asked === "saveResponse")).toHaveLength(1);
  });

  it("answers a repeat whose kept row is gone as in progress, not as an answer", async () => {
    const requests = new ListedRequests();
    requests.saveIfAbsent = () => Promise.resolve(false);

    const repeat = await dedupedMcpCall(appOf(requests), TRUSTED, counting().run);

    expect(repeat.isError).toBe(true);
    expect(repeat._meta).toMatchObject({
      "agboss.dev/error": { code: "mesh.request-in-progress" },
    });
  });

  it("forgets a call that threw, rethrows its error, and runs the next try", async () => {
    const requests = new ListedRequests();
    const app = appOf(requests);
    const failure = new Error("the desk is closed");

    await expect(dedupedMcpCall(app, TRUSTED, () => Promise.reject(failure))).rejects.toBe(failure);

    expect(requests.asked).toEqual(["saveIfAbsent", "deleteByKey"]);
    expect(
      await requests.findByKey({ tenantId: "acme", peer: "orders-app", idempotencyKey: "c-1" }),
    ).toBeUndefined();
    const again = counting();
    expect(await dedupedMcpCall(app, TRUSTED, again.run)).toEqual(result("paid 1"));
  });

  it("#1609: forgets a failure in which nothing ran, answering it; keeps any other failure", async () => {
    const requests = new ListedRequests();
    const app = appOf(requests);
    const failing = (didNothing: boolean) => () =>
      guarded(
        () => Promise.reject(new Error("no")),
        () => didNothing,
      );

    const refused = await dedupedMcpCall(app, TRUSTED, failing(true));
    expect(requests.asked).toEqual(["saveIfAbsent", "deleteByKey"]);
    const failed = await dedupedMcpCall(app, TRUSTED, failing(false));
    const repeat = await dedupedMcpCall(app, TRUSTED, counting().run);

    expect(refused).toMatchObject({ isError: true });
    expect(failed).toEqual(refused);
    expect(repeat).toEqual(failed);
  });

  it("keeps a call by its tenant, its peer and its call id: any other runs again", async () => {
    const app = appOf(new ListedRequests());
    const { run, runs } = counting();

    await dedupedMcpCall(app, TRUSTED, run);
    await dedupedMcpCall(app, { ...TRUSTED, tenantId: "globex" }, run);
    await dedupedMcpCall(app, { ...TRUSTED, peer: "billing-app" }, run);
    await dedupedMcpCall(app, { ...TRUSTED, callId: "c-2" }, run);

    expect(runs.count).toBe(4);
  });

  it("a call of no tenant is kept under the default tenant", async () => {
    const requests = new ListedRequests();

    await dedupedMcpCall(appOf(requests), { ...TRUSTED, tenantId: undefined }, counting().run);

    expect(requests.saved[0]?.tenantId).toBe("default");
  });
});

/** A store that lists the renewals of a lease it was asked, and answers each as `renewing` says. */
class RenewalsListed extends ListedRequests {
  readonly renewals: { attemptId: string; lockedUntil: string }[] = [];
  renewing: () => Promise<boolean> = () => Promise.resolve(true);

  override renewLease(key: MeshRequestKey, attemptId: string, lockedUntil: string) {
    this.renewals.push({ attemptId, lockedUntil });
    return this.renewing().then(
      (renewed) => renewed && super.renewLease(key, attemptId, lockedUntil),
    );
  }
}

describe("#1356: a running call renews its lease", () => {
  /** A handler held until `release`, on a store and a clock the test moves. */
  const heldCall = (requests: RenewalsListed, clock: VirtualClock) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const first = dedupedMcpCall(appOf(requests, true, clock), TRUSTED, async () => {
      await held;
      return result("done");
    });
    return { first, release };
  };
  const lockedAt = (seconds: number): string =>
    new Date(NOW.getTime() + seconds * 1000).toISOString();

  it("every ten seconds, for thirty seconds from then, as the attempt that holds it, until the handler ends", async () => {
    const requests = new RenewalsListed();
    const clock = new VirtualClock(NOW);
    const { first, release } = heldCall(requests, clock);

    await clock.advance(seconds(9));
    expect(requests.renewals).toEqual([]);
    await clock.advance(seconds(1));
    await clock.advance(seconds(10));
    await clock.advance(seconds(10));

    const attemptId = requests.saved[0]?.attemptId ?? "";
    expect(requests.renewals).toEqual([
      { attemptId, lockedUntil: lockedAt(40) },
      { attemptId, lockedUntil: lockedAt(50) },
      { attemptId, lockedUntil: lockedAt(60) },
    ]);
    release();
    await first;
    await clock.advance(seconds(60));
    expect(requests.renewals).toHaveLength(3);
  });

  it("not at all when the handler ends before its first look", async () => {
    const requests = new RenewalsListed();
    const clock = new VirtualClock(NOW);

    await dedupedMcpCall(appOf(requests, true, clock), TRUSTED, () => Promise.resolve(result("x")));
    await clock.advance(seconds(60));

    expect(requests.renewals).toEqual([]);
  });

  it("no more once a newer attempt owns the request (fenced)", async () => {
    const requests = new RenewalsListed();
    requests.renewing = () => Promise.resolve(false);
    const clock = new VirtualClock(NOW);
    const { first, release } = heldCall(requests, clock);

    await clock.advance(seconds(10));
    await clock.advance(seconds(10));
    await clock.advance(seconds(10));
    release();
    await first;

    expect(requests.renewals).toHaveLength(1);
  });

  it("again at the next look when the store did not answer", async () => {
    const requests = new RenewalsListed();
    requests.renewing = () => Promise.reject(new Error("the store is down"));
    const clock = new VirtualClock(NOW);
    const { first, release } = heldCall(requests, clock);

    await clock.advance(seconds(10));
    await clock.advance(seconds(10));
    release();

    expect(await first).toEqual(result("done"));
    expect(requests.renewals).toHaveLength(2);
  });

  it("no more when the clock cannot wait: the call still runs and answers", async () => {
    class NoTimer extends VirtualClock {
      override sleep(): Promise<void> {
        return Promise.reject(new Error("no timer"));
      }
    }
    const requests = new RenewalsListed();

    const answer = await dedupedMcpCall(appOf(requests, true, new NoTimer(NOW)), TRUSTED, () =>
      Promise.resolve(result("done")),
    );

    expect(answer).toEqual(result("done"));
    expect(requests.renewals).toEqual([]);
  });
});

describe("#1356: the slot of a call of another owner", () => {
  it("is o: and the hash of the owner and the call id, as the JSON of the pair", async () => {
    const requests = new ListedRequests();

    await dedupedMcpCall(appOf(requests), { ...TRUSTED, ownerId: "dana" }, counting().run);
    await dedupedMcpCall(appOf(requests), { ...TRUSTED, callId: "o:mine" }, counting().run);

    const hash = (pair: unknown) => createHash("sha256").update(JSON.stringify(pair)).digest("hex");
    expect(requests.saved.map((record) => record.idempotencyKey)).toEqual([
      `o:${hash(["dana", "c-1"])}`,
      `o:${hash([null, "o:mine"])}`,
    ]);
  });
});

describe("#1366: a call that is never deduplicated", () => {
  const runsEach = async (call: McpDedupeCall, hasSettings = true) => {
    const requests = new ListedRequests();
    const app = appOf(requests, hasSettings);
    const { run, runs } = counting();

    const first = await dedupedMcpCall(app, call, run);
    const second = await dedupedMcpCall(app, call, run);

    expect([first, second]).toEqual([result("paid 1"), result("paid 2")]);
    expect(runs.count).toBe(2);
    expect(requests.asked).toEqual([]);
  };

  it("one of no trusted peer", () => runsEach({ ...TRUSTED, peer: undefined }));

  it("one with no call id", () => runsEach({ ...TRUSTED, callId: undefined }));

  it("one of a tenant whose id is no key's text: it runs, and its execution refuses it", async () => {
    await runsEach({ ...TRUSTED, tenantId: "t\uD800" });
    await runsEach({ ...TRUSTED, tenantId: "" });
  });

  it("one of an application with no mesh settings", () => runsEach(TRUSTED, false));
});
