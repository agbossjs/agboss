/**
 * #1843 (unwind-launch shard) — unit coverage for `for-undo.ts`: `assertNotForUndo`,
 * `refusedForUndo`, and `channelRefusedForUndo`.
 */
import { describe, expect, it, vi } from "vitest";
import { Channel } from "../../src/components/decorators.js";
import { ms } from "../../src/units/index.js";
import { assertNotForUndo, channelRefusedForUndo, refusedForUndo } from "../../src/app/for-undo.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { asFixture } from "../helpers/as-fixture.js";

class PlainService {
  readonly tag = "plain";
  ping(value: string): string {
    return `${this.tag}:${value}`;
  }
}

@Channel({ name: "email-channel", target: PlainService, ttl: ms(60_000) })
class EmailChannel {
  readonly label = "email";
  send(to: string): string {
    return `${this.label}:${to}`;
  }
}

const frameOf = (isForUndo: boolean, lease?: FrameSpec["execution"]["lease"]): FrameSpec =>
  asFixture<FrameSpec>({
    execution: {
      executionId: "exec-1",
      rootExecutionId: "root-1",
      signal: new AbortController().signal,
      tenant: { tenantId: "acme" },
      ...(lease === undefined ? {} : { lease }),
    },
    step: {
      isForUndo,
      idempotencyKey: "step-1",
    },
  });

const leaseOf = (over: Partial<NonNullable<FrameSpec["execution"]["lease"]>> = {}) =>
  asFixture<NonNullable<FrameSpec["execution"]["lease"]>>({
    scopeKey: "scope-1",
    tenantId: "acme",
    leaseExecutionId: "lease-exec-1",
    ...over,
  });

describe("assertNotForUndo", () => {
  it("does nothing outside a frame, outside isForUndo, or without a lease", async () => {
    expect(() => {
      assertNotForUndo("EmailChannel.send");
    }).not.toThrow();

    await expect(
      runInFrame(frameOf(false, leaseOf()), async () => {
        assertNotForUndo("EmailChannel.send");
      }),
    ).resolves.toBeUndefined();

    await expect(
      runInFrame(frameOf(true), async () => {
        assertNotForUndo("EmailChannel.send");
      }),
    ).resolves.toBeUndefined();
  });

  it("throws CancelFenced with token 0 when lease has no token or cancelFound", async () => {
    let caught: unknown;
    try {
      await runInFrame(frameOf(true, leaseOf()), async () => {
        assertNotForUndo("EmailChannel.send");
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ExecutionError.CancelFenced);
    const fenced = caught as ExecutionError.CancelFenced;
    expect(fenced.details).toMatchObject({
      scopeKey: "scope-1",
      tenantId: "acme",
      leaseExecutionId: "lease-exec-1",
      rootExecutionId: "exec-1",
      token: 0,
      effect: "EmailChannel.send",
    });
  });

  it("notifies lease.cancelFound and preserves the lease token", async () => {
    const cancelFound = vi.fn();
    let caught: unknown;
    try {
      await runInFrame(frameOf(true, leaseOf({ token: 7, cancelFound })), async () => {
        assertNotForUndo("Mail.deliver");
      });
    } catch (error) {
      caught = error;
    }

    expect(cancelFound).toHaveBeenCalledExactlyOnceWith(caught);
    expect((caught as ExecutionError.CancelFenced).details).toMatchObject({
      token: 7,
      effect: "Mail.deliver",
    });
  });
});

describe("refusedForUndo", () => {
  it("returns primitives and null unchanged, caches proxies, keeps non-functions, and names methods on refusal", async () => {
    expect(refusedForUndo(null)).toBeNull();
    expect(refusedForUndo<unknown>(undefined)).toBeUndefined();
    expect(refusedForUndo("text")).toBe("text");
    expect(refusedForUndo(42)).toBe(42);

    const svc = new PlainService();
    const wrapped = refusedForUndo(svc);
    expect(refusedForUndo(svc)).toBe(wrapped);
    expect(wrapped.tag).toBe("plain");
    expect(wrapped.ping("ok")).toBe("plain:ok");

    let caught: unknown;
    try {
      await runInFrame(frameOf(true, leaseOf()), async () => {
        wrapped.ping("no");
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ExecutionError.CancelFenced);
    expect((caught as ExecutionError.CancelFenced).details).toMatchObject({
      effect: "PlainService.ping",
    });
  });
});

describe("channelRefusedForUndo", () => {
  it("wraps channels by token or instance constructor metadata, and leaves non-channels, null, and primitives alone", () => {
    const plain = new PlainService();
    const email = new EmailChannel();

    expect(channelRefusedForUndo(plain, plain, EmailChannel)).not.toBe(plain);
    expect(channelRefusedForUndo(email, email, PlainService)).not.toBe(email);
    expect(channelRefusedForUndo(plain, plain, PlainService)).toBe(plain);
    expect(channelRefusedForUndo(plain, null, PlainService)).toBe(plain);
    expect(channelRefusedForUndo(plain, undefined, PlainService)).toBe(plain);
    expect(channelRefusedForUndo(plain, "not-an-object", PlainService)).toBe(plain);
  });
});
