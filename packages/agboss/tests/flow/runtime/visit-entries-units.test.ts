/**
 * #633 (undo shard) — what one visit does to the undoable actions (`entriesOfVisit`) on its own: an
 * undoable action opens an entry with what its undo reads (a branch's own value under its variant's
 * slot), its next place in the tree's order, its committer; an undo action closes the newest open
 * entry it undoes; a committer commits what it commits — not when it failed, never the entry it
 * closed —; a finish commits what has no committer; the registry mirrors what was written.
 */
import { describe, expect, it, vi } from "vitest";
import { Text } from "../../../src/dto/index.js";

const mockLookedAt = vi.hoisted(() => ({
  value: undefined as { readonly ranFor?: string } | undefined,
}));
vi.mock("../../../src/flow/runtime/compensation/skipped-undo.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/flow/runtime/compensation/skipped-undo.js")
  >()),
  lookedAtBy: () => mockLookedAt.value,
}));
import { Action, listOf, oneOf } from "../../../src/index.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
  type VisitCompensationSite,
} from "../../../src/flow/compensation.js";
import { slotOfDto, slotOfField } from "../../../src/flow/analyse/scope.js";
import { entriesOfVisit } from "../../../src/flow/runtime/compensation/visit-entries.js";
import { bareRecordOf, ComponentKind } from "../../../src/flow/runtime/records.js";
import { entryOf } from "./fixtures/compensation-entries.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";
import { seconds } from "../../../src/units/index.js";

class BookingDto {
  @Text({ prompt: "the booking" })
  bookingId!: string;
}

class WaitlistDto {
  @Text({ prompt: "the waitlist place" })
  placeId!: string;
}

class GuestDto {
  @Text({ prompt: "the guest" })
  name!: string;
}

@Action({
  timeout: seconds(30),
  name: "cancel-booking-action",
  description: "Cancels",
  effect: "idempotent",
  deps: [FencedEffectRepository],
  input: { booking: BookingDto, guest: GuestDto },
})
class CancelBookingAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "confirm-booking-action",
  description: "Confirms",
  effect: "read-only",
  input: {},
})
class ConfirmBookingAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  timeout: seconds(30),
  name: "book-action",
  description: "Books",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: {},
  output: BookingDto,
  compensateWith: CancelBookingAction,
  committedBy: ConfirmBookingAction,
})
class BookAction {
  execute(): Promise<BookingDto> {
    return Promise.resolve({ bookingId: "b-1" });
  }
}

@Action({
  timeout: seconds(30),
  name: "plain-action",
  description: "Nothing to undo",
  effect: "read-only",
  input: {},
})
class PlainAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

const BOOKING_SLOT = slotOfDto(BookingDto);
const GUEST_SLOT = slotOfDto(GuestDto);
const WAITLIST_SLOT = slotOfDto(WaitlistDto);

const stepOf = (nodeId: string) => ({
  component: { type: Object, ...bareRecordOf(nodeId, ComponentKind.Action) },
  nodeId,
  visitNumber: 2,
  idempotencyKey: `root-1:${nodeId}:2`,
  callId: undefined,
  itemIndex: undefined,
  copyNumber: 1,
  toolLoopIteration: undefined,
  validationAttempts: 0,
});

const record = (slot: string, value: unknown, producer = "book-action") => ({
  valueId: `${producer}:2/${slot}`,
  slot,
  producer,
  value,
  builtFrom: [],
});

function siteOf(
  nodeId: string,
  component: unknown,
  overrides: Partial<VisitCompensationSite> = {},
): VisitCompensationSite {
  return {
    node: {
      id: nodeId,
      kind: ComponentKind.Action,
      component,
      declaration: { kind: ComponentKind.Action },
    } as never,
    entries: [],
    frame: {
      step: stepOf(nodeId),
      execution: {
        executionId: "root-1",
        tenant: { tenantId: "acme" },
        lease: { scopeKey: "the-lease" },
      },
    } as never,
    scope: { [GUEST_SLOT]: record(GUEST_SLOT, { name: "ada" }, "start") },
    startedAt: new Date("2026-10-20T12:00:00.000Z"),
    endedAt: new Date("2026-10-20T12:00:01.000Z"),
    ...overrides,
  };
}

describe("#633: an undoable action's visit opens an entry", () => {
  it("its step, its undo and committer, what its undo reads, after the newest it knows", () => {
    const scope = {
      [GUEST_SLOT]: record(GUEST_SLOT, { name: "ada" }, "start"),
      [BOOKING_SLOT]: record(BOOKING_SLOT, { bookingId: "b-1" }),
      unread: record("UnreadDto", {}),
    };
    const entries = [entryOf("older", { sequence: 3 })];

    const [opened] = entriesOfVisit(siteOf("book-action", BookAction, { scope, entries }));

    expect(opened).toStrictEqual({
      key: "root-1:book-action:2",
      executionId: "root-1",
      sequence: 4,
      action: "book-action",
      compensated: expect.objectContaining({ nodeId: "book-action", visitNumber: 2 }) as never,
      compensator: "cancel-booking-action",
      committer: "confirm-booking-action",
      input: { [GUEST_SLOT]: scope[GUEST_SLOT], [BOOKING_SLOT]: scope[BOOKING_SLOT] },
      status: CompensationEntryStatus.Open,
    });
  });

  it("a slot its undo reads that the scope lacks: not in its snapshot", () => {
    const [opened] = entriesOfVisit(siteOf("book-action", BookAction, { scope: {} }));

    expect(opened?.input).toStrictEqual({});
  });

  it("the registry gives its place in the tree's order, and mirrors the entry with the lease of its step", () => {
    const registry = { nextSequence: vi.fn(() => 9), write: vi.fn() };
    const parts = { timeout: 1, registry } as never;

    const written = entriesOfVisit(siteOf("book-action", BookAction, { parts }));

    expect(written.map((entry) => entry.sequence)).toEqual([9]);
    expect(registry.nextSequence).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "root-1" },
      0,
    );
    expect(registry.write).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "root-1" },
      written,
      "the-lease",
    );
  });

  it("an action that failed, one without an undo, a node of no action: no entry, nothing mirrored", () => {
    const registry = { nextSequence: vi.fn(() => 1), write: vi.fn() };
    const parts = { timeout: 1, registry } as never;

    const failed = entriesOfVisit(
      siteOf("book-action", BookAction, { parts, failure: new Error("declined") }),
    );
    const plain = entriesOfVisit(siteOf("plain-action", PlainAction, { parts }));
    const other = entriesOfVisit(siteOf("other-node", Object, { parts }));

    expect([failed, plain, other]).toEqual([[], [], []]);
    expect(registry.write).not.toHaveBeenCalled();
  });

  it("no committer declared: none on the entry", () => {
    @Action({
      timeout: seconds(30),
      name: "hold-action",
      description: "Holds",
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      input: {},
      output: BookingDto,
      compensateWith: CancelBookingAction,
    })
    class HoldAction {
      execute(): Promise<BookingDto> {
        return Promise.resolve({ bookingId: "h-1" });
      }
    }

    const [opened] = entriesOfVisit(siteOf("hold-action", HoldAction));

    expect(opened).not.toHaveProperty("committer");
    expect(opened).not.toHaveProperty("launchId");
  });
});

describe("#633: a branch's entry reads the branch's own value", () => {
  const dtos = new Map<string, never>([["waitlist", WaitlistDto as never]]);

  it("its output's slot, built from nothing, with no variant", () => {
    const branch = { launchId: "launch-1", value: { value: { bookingId: "b-2" } }, dtos };

    const [opened] = entriesOfVisit(siteOf("book-action", BookAction, { branch }));

    expect(opened?.launchId).toBe("launch-1");
    expect(opened?.input[BOOKING_SLOT]).toStrictEqual({
      valueId: `book-action:2/${BOOKING_SLOT}`,
      slot: BOOKING_SLOT,
      producer: "book-action",
      value: { bookingId: "b-2" },
      builtFrom: [],
    });
  });

  it("a variant: under its own class's slot, with the variant", () => {
    @Action({
      timeout: seconds(30),
      name: "unwait-action",
      description: "Leaves the waitlist",
      effect: "idempotent",
      deps: [FencedEffectRepository],
      input: { place: WaitlistDto },
    })
    class UnwaitAction {
      execute(): Promise<void> {
        return Promise.resolve();
      }
    }
    @Action({
      timeout: seconds(30),
      name: "wait-action",
      description: "Books or waitlists",
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      input: {},
      output: BookingDto,
      compensateWith: UnwaitAction,
    })
    class WaitAction {
      execute(): Promise<BookingDto> {
        return Promise.resolve({ bookingId: "w-1" });
      }
    }
    const value = { variant: "waitlist", value: { placeId: "p-1" } };
    const branch = { launchId: "launch-1", value, dtos };

    const [opened] = entriesOfVisit(siteOf("wait-action", WaitAction, { branch }));

    expect(opened?.input).toStrictEqual({
      [WAITLIST_SLOT]: {
        valueId: `wait-action:2/${WAITLIST_SLOT}`,
        slot: WAITLIST_SLOT,
        producer: "wait-action",
        value: { placeId: "p-1" },
        variant: "waitlist",
        builtFrom: [],
      },
    });
  });

  it("#1757: a list under its own slot, and the items of each class under theirs", () => {
    const { all, rooms } = { all: listOf(BookingDto, WaitlistDto), rooms: listOf(WaitlistDto) };
    @Action({
      timeout: seconds(30),
      name: "cancel-all-action",
      description: "Cancels all",
      effect: "idempotent",
      deps: [FencedEffectRepository],
      input: { all, rooms },
    })
    class CancelAllAction {
      execute(): Promise<void> {
        return Promise.resolve();
      }
    }
    @Action({
      timeout: seconds(30),
      name: "book-all-action",
      description: "Books all",
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      input: {},
      output: all,
      compensateWith: CancelAllAction,
    })
    class BookAllAction {
      execute(): Promise<BookingDto[]> {
        return Promise.resolve([]);
      }
    }
    const given = [
      { variant: "BookingDto", value: { bookingId: "b-1" } },
      { variant: "WaitlistDto", value: { placeId: "p-1" } },
    ];
    const branch = { launchId: "launch-1", value: { value: given }, dtos };

    const [opened] = entriesOfVisit(siteOf("book-all-action", BookAllAction, { branch }));

    const whole = slotOfField(all).slot;
    const slice = slotOfField(rooms).slot;
    expect(opened?.input).toStrictEqual({
      [whole]: { ...record(whole, given, "book-all-action") },
      [slice]: { ...record(slice, [{ placeId: "p-1" }], "book-all-action") },
    });
  });

  it("an output of one of several classes whose class is not named: the scope as it is", () => {
    @Action({
      timeout: seconds(30),
      name: "either-action",
      description: "Books or waitlists",
      effect: "at-least-once",
      reason: "a test double: a repeat of its step is harmless",
      input: {},
      output: oneOf(BookingDto, WaitlistDto),
      compensateWith: CancelBookingAction,
    })
    class EitherAction {
      execute(): Promise<BookingDto> {
        return Promise.resolve({ bookingId: "e-1" });
      }
    }
    const branch = { launchId: "launch-1", value: { value: { bookingId: "e-1" } }, dtos };

    const [opened] = entriesOfVisit(siteOf("either-action", EitherAction, { branch }));

    expect(Object.keys(opened?.input ?? {})).toEqual([GUEST_SLOT]);
  });

  it("a variant its launch does not know, or no value: the scope as it is", () => {
    const unknown = { launchId: "launch-1", value: { variant: "gone", value: {} }, dtos };
    const none = { launchId: "launch-1", value: undefined, dtos };

    for (const branch of [unknown, none]) {
      const [opened] = entriesOfVisit(siteOf("book-action", BookAction, { branch }));

      expect(Object.keys(opened?.input ?? {})).toEqual([GUEST_SLOT]);
    }
  });
});

describe("#633: an undo action's visit closes the newest open entry it undoes", () => {
  const room = (key: string, sequence: number, status = CompensationEntryStatus.Open) =>
    entryOf(key, { sequence, status, compensator: "cancel-booking-action" });

  it("by the tree's order, never a closed one; its record a side path's", () => {
    const entries = [
      room("new", 3),
      room("old", 1),
      room("mid", 2),
      room("gone", 4, CompensationEntryStatus.Closed),
    ];

    mockLookedAt.value = { ranFor: "new" };
    const [closed] = entriesOfVisit(
      siteOf("cancel-booking-action", CancelBookingAction, { entries }),
    );
    mockLookedAt.value = undefined;

    expect(closed?.key).toBe("new");
    expect(closed?.status).toBe(CompensationEntryStatus.Closed);
    expect(closed?.undo).toMatchObject({
      reason: CompensationReason.SidePath,
      status: CompensationStatus.Compensated,
      startedAt: "2026-10-20T12:00:00.000Z",
      endedAt: "2026-10-20T12:00:01.000Z",
    });
    expect(closed?.undo).not.toHaveProperty("error");
  });

  it("an undo whose own .onError took its failure: closed Failed with the error, nothing committed", () => {
    const entries = [
      room("room", 1),
      entryOf("seat", { sequence: 2, committer: "cancel-booking-action" }),
    ];

    mockLookedAt.value = { ranFor: "room" };
    const written = entriesOfVisit(
      siteOf("cancel-booking-action", CancelBookingAction, {
        entries,
        failure: new Error("desk down"),
      }),
    );
    mockLookedAt.value = undefined;

    expect(written.map((entry) => entry.key)).toEqual(["room"]);
    expect(written[0]?.undo).toMatchObject({
      status: CompensationStatus.Failed,
      error: { message: "desk down" },
    });
  });
});

describe("#633: commits", () => {
  it("a committer commits its open entries — never the one it closed as their undo too", () => {
    const entries: CompensationEntry[] = [
      entryOf("both", {
        sequence: 2,
        compensator: "confirm-booking-action",
        committer: "confirm-booking-action",
      }),
      entryOf("mine", { sequence: 1, committer: "confirm-booking-action" }),
      entryOf("theirs", { sequence: 3, committer: "other-action" }),
      entryOf("done", {
        sequence: 4,
        committer: "confirm-booking-action",
        status: CompensationEntryStatus.Closed,
      }),
    ];

    mockLookedAt.value = { ranFor: "both" };
    const written = entriesOfVisit(
      siteOf("confirm-booking-action", ConfirmBookingAction, { entries }),
    );
    mockLookedAt.value = undefined;

    expect(written.map((entry) => [entry.key, entry.status])).toEqual([
      ["both", CompensationEntryStatus.Closed],
      ["mine", CompensationEntryStatus.Committed],
    ]);
  });

  it("a finish commits the open entries no committer commits, in the tree's order", () => {
    const entries = [
      entryOf("second", { sequence: 2 }),
      entryOf("first", { sequence: 1 }),
      entryOf("committed-later", { sequence: 3, committer: "confirm-booking-action" }),
      entryOf("closed", { sequence: 4, status: CompensationEntryStatus.Closed }),
    ];
    const site = siteOf("done-finish", undefined, { entries });

    const written = entriesOfVisit({
      ...site,
      node: { ...site.node, kind: ComponentKind.WorkflowFinish },
    });

    expect(written.map((entry) => [entry.key, entry.status])).toEqual([
      ["first", CompensationEntryStatus.Committed],
      ["second", CompensationEntryStatus.Committed],
    ]);
  });
});

describe("#1281b: what a child's entries moved up to this workflow are to its own nodes", () => {
  it("an undo action closes the newest entry of its own workflow, never one a child moved up", () => {
    const entries = [
      entryOf("moved", { sequence: 3, compensator: "cancel-booking-action", childPath: ["trip"] }),
      entryOf("own", { sequence: 1, compensator: "cancel-booking-action" }),
    ];

    mockLookedAt.value = { ranFor: "own" };
    const written = entriesOfVisit(
      siteOf("cancel-booking-action", CancelBookingAction, { entries }),
    );
    mockLookedAt.value = undefined;

    expect(written.map((entry) => [entry.key, entry.status])).toEqual([
      ["own", CompensationEntryStatus.Closed],
    ]);
  });

  it("a committer commits the open entries of its own workflow, never one a child moved up", () => {
    const entries = [
      entryOf("moved", { sequence: 2, committer: "confirm-booking-action", childPath: ["trip"] }),
      entryOf("own", { sequence: 1, committer: "confirm-booking-action" }),
    ];

    mockLookedAt.value = { ranFor: "both" };
    const written = entriesOfVisit(
      siteOf("confirm-booking-action", ConfirmBookingAction, { entries }),
    );
    mockLookedAt.value = undefined;

    expect(written.map((entry) => [entry.key, entry.status])).toEqual([
      ["own", CompensationEntryStatus.Committed],
    ]);
  });

  it("a child's finish moves up to its parent what the child holds, its own and its children's, nothing of another execution's", () => {
    const parent = { executionId: "root-1", tenant: { tenantId: "acme" } };
    const site = siteOf("done-finish", undefined, {
      entries: [
        entryOf("own", { sequence: 1, executionId: "child-1" }),
        entryOf("below", { sequence: 2, executionId: "grandchild-1", heldBy: "child-1" }),
        entryOf("another", { sequence: 3, executionId: "other-1" }),
        entryOf("above", { sequence: 4, executionId: "grandchild-2", heldBy: "other-1" }),
      ],
      frame: {
        step: stepOf("done-finish"),
        execution: {
          executionId: "child-1",
          tenant: { tenantId: "acme" },
          parent: { execution: parent },
        },
      } as never,
    });

    const written = entriesOfVisit({
      ...site,
      node: { ...site.node, kind: ComponentKind.WorkflowFinish },
    });

    expect(written.map((entry) => [entry.key, entry.heldBy, entry.status])).toEqual([
      ["own", "root-1", CompensationEntryStatus.Open],
      ["below", "root-1", CompensationEntryStatus.Open],
    ]);
  });
});
