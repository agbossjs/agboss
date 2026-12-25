/**
 * #1626 (AC4): fail-closed HTTP responses for `#1471` `ActorGuard` key errors (`erasure.actor-key-mismatch`,
 * `erasure.actor-key-missing`): `500` on reads and pre-write mutations (no `mayHaveRun`), and `500` with
 * `mayHaveRun: true` when thrown after a write has begun (`duringChange`).
 */
import { afterEach, describe, expect, it } from "vitest";
import { ActorGuard, type RewriteBook } from "../../../src/core/actors/actor-guard.js";
import { ActorShape } from "../../../src/core/actors/actor-shapes.js";
import { ActorKeyMismatchError, ActorKeyMissingError } from "../../../src/core/erasure-errors.js";
import { duringChange } from "../../../src/core/made-change.js";
import { ActorKeyring } from "../../../src/infrastructure/actor-keys.js";
import { answerFor } from "../../../src/http/control-plane/failure.js";
import { fakeApp, get, post, serve, TOKENS, type Served } from "./listener-fixture.js";

let served: Served | undefined;
afterEach(async () => {
  await served?.stop();
  served = undefined;
});

describe("#1626: ActorGuard and anonymisation key errors over HTTP", () => {
  it("fails closed with 500 on reads and pre-write mutations when a tenant's rewrite key does not match", async () => {
    const fake = fakeApp();
    const book: RewriteBook = {
      hasAny: () => true,
      hasUnreadable: () => true,
      rewriteOf: () => undefined,
    };
    const guard = new ActorGuard(book, () => new ActorKeyring({ key: "different-key-0123456789" }));
    const mismatch = (): Error => {
      try {
        guard.value("acme", ActorShape.Transition, "actor-1");
        throw new Error("expected ActorGuard to throw");
      } catch (error) {
        return error as Error;
      }
    };

    const err = mismatch();
    expect(answerFor(err).cause).toBe(err);
    const reported: unknown[] = [];
    fake.outcomes.set("listPauses", err);
    fake.outcomes.set("cancel", err);
    served = await serve(fake, { onError: (error) => reported.push(error) });

    const read = await get(served, "/control/v1/pauses?tenantId=acme", TOKENS.acme);
    expect(read.status).toBe(500);
    expect(read.body.error).toMatchObject({ code: "erasure.actor-key-mismatch" });
    expect(reported[0]).toBeInstanceOf(ActorKeyMismatchError);

    const write = await post(served, "/control/v1/threads/t1/cancel", TOKENS.acme, {
      tenantId: "acme",
    });
    expect(write.status).toBe(500);
    expect(write.body.error).toMatchObject({ code: "erasure.actor-key-mismatch" });
    expect(write.body.error).not.toHaveProperty("mayHaveRun", true);
  });

  it("reports 500 for ActorKeyMissingError and sets mayHaveRun only when thrown during a started change", async () => {
    const fake = fakeApp();
    fake.outcomes.set("listPauses", new ActorKeyMissingError());
    fake.outcomes.set("cancel", duringChange(new ActorKeyMismatchError()));
    served = await serve(fake);

    const read = await get(served, "/control/v1/pauses?tenantId=acme", TOKENS.acme);
    expect(read.status).toBe(500);
    expect(read.body.error).toMatchObject({ code: "erasure.actor-key-missing" });

    const mid = await post(served, "/control/v1/threads/t1/cancel", TOKENS.acme, {
      tenantId: "acme",
    });
    expect(mid.status).toBe(500);
    expect(mid.body.error).toMatchObject({
      code: "erasure.actor-key-mismatch",
      mayHaveRun: true,
    });
  });
});
