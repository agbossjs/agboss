import { fenceOf } from "../../../src/flow/context/execution-fence.js";
/**
 * #471 — the fence view on its own: a frame whose lease is yielded (or holds no token) refuses every
 * member by name, `renewNow()` rejecting rather than throwing; `fenceOver` reads its lease at each
 * use and builds the fenced error for that lease's scope and token.
 */
import { describe, expect, it } from "vitest";
import type { ExecutionFacts, Frame, FrameLease } from "../../../src/flow/context/frame.js";
import { fenceOver, liveFenceOf } from "../../../src/flow/context/execution-fence.js";
import { ExecutionContextUnavailableError, ExecutionError } from "../../../src/index.js";

const leaseWith = (overrides: Partial<FrameLease>): FrameLease => ({
  tenantId: "acme",
  leaseExecutionId: "root-1",
  scopeKey: "acme:root-1",
  token: 3,
  trustedUntil: 1_000,
  isYielded: false,
  assertHeld: () => undefined,
  renewNow: () => Promise.resolve(),
  enterStep: () => Promise.resolve(() => undefined),
  ...overrides,
});

const frameWith = (lease: FrameLease) => (): Frame =>
  ({ execution: { lease } as Partial<ExecutionFacts> }) as Frame;

const SYNC_MEMBERS = [
  ["scopeKey", (fence: ReturnType<typeof liveFenceOf>) => fence.scopeKey],
  ["tenantId", (fence: ReturnType<typeof liveFenceOf>) => fence.tenantId],
  ["leaseExecutionId", (fence: ReturnType<typeof liveFenceOf>) => fence.leaseExecutionId],
  ["token", (fence: ReturnType<typeof liveFenceOf>) => fence.token],
  ["holderInstanceId", (fence: ReturnType<typeof liveFenceOf>) => fence.holderInstanceId],
  ["trustedUntil", (fence: ReturnType<typeof liveFenceOf>) => fence.trustedUntil],
  [
    "assertHeld",
    (fence: ReturnType<typeof liveFenceOf>) => {
      fence.assertHeld();
    },
  ],
  ["fencedError", (fence: ReturnType<typeof liveFenceOf>) => fence.fencedError(4)],
] as const;

describe.each([
  ["yielded for remote children", { isYielded: true, token: undefined }],
  ["holding no token", { token: undefined }],
])("#471: a fence whose lease is %s", (_case, overrides) => {
  const fence = liveFenceOf(frameWith(leaseWith(overrides)), "ReleaseAction");

  it.each(SYNC_MEMBERS)("refuses %s by its name", (member, read) => {
    expect(() => read(fence)).toThrow(ExecutionContextUnavailableError);
    expect(() => read(fence)).toThrow(
      `ReleaseAction read the lease fence.${member} while its lease is yielded for remote children.`,
    );
  });

  it("renewNow() rejects with the same refusal, never throws synchronously", async () => {
    const confirmed = fence.renewNow();

    await expect(confirmed).rejects.toThrow(ExecutionContextUnavailableError);
    await expect(confirmed).rejects.toThrow("the lease fence.renewNow while its lease");
  });
});

describe("#471: fenceOver", () => {
  it("reads each member of the lease it is given at that moment", () => {
    let lease = leaseWith({});
    const fence = fenceOver(() => lease);
    expect([fence.scopeKey, fence.tenantId, fence.leaseExecutionId, fence.token]).toEqual([
      "acme:root-1",
      "acme",
      "root-1",
      3,
    ]);
    expect(fence.trustedUntil).toEqual(new Date(1_000));

    lease = leaseWith({ scopeKey: "acme:root-2", token: 4, trustedUntil: 2_000 });

    expect([fence.scopeKey, fence.token]).toEqual(["acme:root-2", 4]);
    expect(fence.trustedUntil).toEqual(new Date(2_000));
  });

  it("a lease without a token reads as token 0, in the fenced error too", () => {
    const fence = fenceOver(() => leaseWith({ token: undefined }));

    const fenced = fence.fencedError();

    expect(fence.token).toBe(0);
    expect(fenced).toBeInstanceOf(ExecutionError.Fenced);
    expect(fenced).toMatchObject({ scopeKey: "acme:root-1", token: 0, observedToken: undefined });
  });

  it("assertHeld() and renewNow() are the lease's own", async () => {
    const lost = new Error("lost");
    const fence = fenceOver(() =>
      leaseWith({
        assertHeld: () => {
          throw lost;
        },
        renewNow: () => Promise.reject(lost),
      }),
    );

    expect(() => {
      fence.assertHeld();
    }).toThrow(lost);
    await expect(fence.renewNow()).rejects.toBe(lost);
  });

  it("is frozen: a member cannot be replaced", () => {
    const fence = fenceOver(() => leaseWith({}));

    expect(Object.isFrozen(fence)).toBe(true);
  });
});

describe("#1689 review: the fence names its lease's holder", () => {
  it("reads the holder the lease names, at each use, and none where the lease names none", () => {
    let holder: string | undefined = "instance-1";
    const fence = fenceOver(() => leaseWith({ holderInstanceId: holder }));

    expect(fence.holderInstanceId).toBe("instance-1");
    holder = "instance-2";
    expect(fence.holderInstanceId).toBe("instance-2");
    expect(fenceOver(() => leaseWith({})).holderInstanceId).toBeUndefined();
  });
});

describe("the fence exposes the active undoId from the current frame", () => {
  it("reads undoId through frameOf naming 'the lease fence.undoId' on liveFenceOf and through undoIdOf on fenceOver", () => {
    const seen: string[] = [];
    let undoId: string | undefined = "undo-1";
    const frameOf = (field: string): Frame => {
      seen.push(field);
      return {
        execution: { lease: leaseWith({}), undoId } as Partial<ExecutionFacts>,
      } as Frame;
    };
    const live = liveFenceOf(frameOf, "UndoAction");

    expect(live.undoId).toBe("undo-1");
    expect(seen).toEqual(["the lease fence.undoId"]);
    undoId = undefined;
    expect(live.undoId).toBeUndefined();

    const custom = fenceOver(
      () => leaseWith({}),
      () => "undo-2",
    );
    expect(custom.undoId).toBe("undo-2");
  });
});
