/** #1466, #1467: the shapes the trust module hands to its callers. */
import { expectTypeOf, test } from "vitest";
import {
  ChangeKind,
  ItemState,
  SurfaceKind,
  surfaceOf,
  deriveStates,
  unmatchedSurfaces,
  verifySshsig,
  type BoundFinding,
  type ItemStatus,
  type Surface,
} from "../../src/internal.js";

test("a surface is named parts and one hash", () => {
  expectTypeOf(surfaceOf).returns.toEqualTypeOf<Surface>();
  expectTypeOf<Surface["parts"]>().toEqualTypeOf<Readonly<Record<string, string>>>();
  expectTypeOf<Surface["kind"]>().toEqualTypeOf<SurfaceKind>();
  expectTypeOf(unmatchedSurfaces).returns.toEqualTypeOf<readonly BoundFinding[]>();
});

test("approval is derived: there is no `reviewed` state, and a status names its state", () => {
  expectTypeOf<`${ItemState}`>().toEqualTypeOf<
    "draft" | "approved" | "stale" | "retired" | "orphaned" | "forked"
  >();
  // `reviewed` is gone (#1467)
  expectTypeOf<"reviewed">().not.toExtend<`${ItemState}`>();
  expectTypeOf(deriveStates).returns.toEqualTypeOf<readonly ItemStatus[]>();
  expectTypeOf<`${ChangeKind}`>().toEqualTypeOf<
    "structural" | "calibration" | "semantic" | "retire" | "invariant-retire" | "waiver" | "rename"
  >();
});

test("a verification is ok with the key, or fails with a reason", () => {
  type Result = ReturnType<typeof verifySshsig>;
  expectTypeOf<Extract<Result, { ok: false }>["reason"]>().toBeString();
  expectTypeOf<Extract<Result, { ok: true }>["userPresent"]>().toEqualTypeOf<boolean>();
});
