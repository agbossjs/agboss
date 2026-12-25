import type { ExperimentRepository } from "../../infrastructure/experiment.repository.js";
import { CONTROL, ExperimentMode, SLOT_COUNT } from "../../experiments/types.js";
import type { ExperimentRecord, PinSource, StickyPin } from "../../experiments/record.js";

/** The fixtures of the experiment store's contract cases (#1665). */

export const T0 = new Date("2026-01-05T09:00:00.000Z");

/** The ring of one control and one variant `v1` with the first `slots` slots. */
export const ringOf = (slots: number): readonly string[] =>
  Array.from({ length: SLOT_COUNT }, (_, slot) => (slot < slots ? "v1" : CONTROL));

/** An active profile-split experiment of `workflow` for `tenantScope`, made at `T0` plus `minutes`. */
export const experimentOf = (
  experimentId: string,
  overrides: Partial<ExperimentRecord> = {},
  minutes = 0,
): ExperimentRecord => ({
  experimentId,
  name: `name of ${experimentId}`,
  workflow: "support",
  tenantScope: "acme",
  mode: ExperimentMode.ProfileSplit,
  stickyBy: "thread",
  control: { profile: "base" },
  variants: [{ variantId: "v1", profile: "haiku", weightBps: 100, status: "active" }],
  salt: `salt-${experimentId}`,
  slotMap: ringOf(10),
  status: "active",
  version: 1,
  createdAt: new Date(T0.getTime() + minutes * 60_000),
  updatedAt: new Date(T0.getTime() + minutes * 60_000),
  ...overrides,
});

/** A pin of `variantId` for the subject `subjectKey` of `experimentId`. */
export const pinOf = (
  subjectKey: string,
  variantId = "v1",
  overrides: Partial<StickyPin> = {},
): StickyPin => ({
  tenantId: "acme",
  experimentId: "exp-1",
  kind: "thread",
  subjectKey,
  variantId,
  threadId: subjectKey,
  createdAt: T0,
  ...overrides,
});

/** The tree `pin` is written for: a new one, of the pin's own owner and thread. */
export const sourceOf = (pin: StickyPin): PinSource => ({
  rootExecutionId: `root of ${pin.subjectKey}`,
  ownerId: pin.ownerId,
  threadId: pin.threadId,
});

/** Writes `pin` for a tree no erasure has met; the pin that is kept. */
export async function pinnedIn(store: ExperimentRepository, pin: StickyPin): Promise<StickyPin> {
  const outcome = await store.pin(pin, sourceOf(pin));
  if (outcome.kind === "erased") throw new Error("a pin of a tree no erasure met was refused");
  return outcome.pin;
}
