/**
 * #1620 AC1 — the bounded store in a dry run: a call is answered by the overlay of the run when the run belongs to
 * this very application instance (its parts) and the application routes dry runs; by the live store otherwise.
 */
import { describe, expect, it } from "vitest";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import { boundedStoreOf, type StoreCallParts } from "../../src/app/store-call-bound.js";
import { VirtualClock } from "../../src/testing/index.js";

class Ledger {
  constructor(readonly name: string) {}

  who(): Promise<string> {
    return Promise.resolve(this.name);
  }
}

const parts = (routesDryRun?: boolean): StoreCallParts => ({
  clock: new VirtualClock(),
  ...(routesDryRun === undefined ? {} : { routesDryRun }),
});

/** A run owned by `owner` whose overlay of `Ledger` is `overlay`; `asked` tells what the run was asked. */
function runOf(owner: object, overlay: Ledger | undefined) {
  const asked: unknown[] = [];
  const host = {
    overlayOf: (contract: unknown) => {
      asked.push(contract);
      return overlay;
    },
  };
  return {
    asked,
    scope: new DryRunScope(owner, resolvedDryRun(true), host, () => new Date(0)),
  };
}

describe("#1620 AC1 a bounded store in a dry run", () => {
  it("AC1: the run's overlay answers when the application routes dry runs and the run is its own", async () => {
    const bound = parts(true);
    const store = boundedStoreOf(Ledger, new Ledger("live"), bound);
    const { scope, asked } = runOf(bound, new Ledger("overlay"));

    expect(await inDryRun(scope, () => store.who())).toBe("overlay");
    expect(asked).toEqual([Ledger]);
    expect(await store.who()).toBe("live");
  });

  it("AC1: another application's dry run, or an application that does not route them, leaves the live store", async () => {
    const own = parts(true);
    const unrouted = parts();
    const refusing = parts(false);
    const other = runOf({}, new Ledger("overlay"));
    const forUnrouted = runOf(unrouted, new Ledger("overlay"));
    const forRefusing = runOf(refusing, new Ledger("overlay"));

    expect(
      await inDryRun(other.scope, () => boundedStoreOf(Ledger, new Ledger("live"), own).who()),
    ).toBe("live");
    expect(
      await inDryRun(forUnrouted.scope, () =>
        boundedStoreOf(Ledger, new Ledger("live"), unrouted).who(),
      ),
    ).toBe("live");
    expect(
      await inDryRun(forRefusing.scope, () =>
        boundedStoreOf(Ledger, new Ledger("live"), refusing).who(),
      ),
    ).toBe("live");
    expect([other.asked, forUnrouted.asked, forRefusing.asked]).toEqual([[], [], []]);
  });

  it("AC1: a contract the run keeps live (no overlay) is the live store", async () => {
    const bound = parts(true);
    const store = boundedStoreOf(Ledger, new Ledger("live"), bound);

    expect(await inDryRun(runOf(bound, undefined).scope, () => store.who())).toBe("live");
  });
});
