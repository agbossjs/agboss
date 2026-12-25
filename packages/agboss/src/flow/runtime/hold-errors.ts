import { isToSettle, type UnknownEffect } from "./compensation/unknown-effects.js";
import { unknownEffectsText } from "./compensation/unknown-effects-text.js";
import { AGBossError } from "../../core/errors.js";
import type { UnknownCall } from "../context/frame-hold.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";

/**
 * What the runtime throws when it must not run a step (#1458, ADR-0040): a broken invariant of the
 * program or the deployment, not a failure of a step. It names the node, the field and the producer the
 * analysis expected — ids and names, never a value. It passes through a step as it is (`passesThrough`),
 * is not retried, no `.onError` takes it (`execution.hold` is a no-handler code) and no model reads it:
 * the pass that meets it ends with the execution held.
 */
export class HeldStepError extends AGBossError {
  static override readonly code: string = "execution.hold";
  readonly reason: HoldReason;

  constructor(reason: HoldReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

/** The build or the profile a tree is pinned to (#1665) is run by no instance: it waits held, never moved on another. */
export class VariantUnavailableError extends HeldStepError {
  static override readonly code: string = "execution.hold.variant-unavailable";

  constructor(what: string) {
    super(HoldReason.VariantUnavailable, `the tree is pinned to ${what}, which no instance runs`);
  }
}

/** A required field of a node about to run has no value in the path scope. */
export class RequiredInputMissingError extends HeldStepError {
  static override readonly code: string = "execution.hold.required-input-missing";
  readonly node: string;
  readonly field: string;
  /** The nodes the analysis expected to write the field's slot (none when the analysis names none). */
  readonly producers: readonly string[];
  /** The value is there: a list of several classes under a name another locale sorted (#1757). */
  readonly isStoredOtherwise: boolean;

  constructor(site: {
    readonly node: string;
    readonly field: string;
    readonly producers: readonly string[];
    readonly isStoredOtherwise?: boolean;
  }) {
    const expected =
      site.producers.length === 0 ? "no producer" : `expected from ${site.producers.join(", ")}`;
    super(
      HoldReason.RequiredInputMissing,
      `node ${site.node} is held: its required input field ${site.field} has no value (${expected}) — the step did not run`,
    );
    this.node = site.node;
    this.field = site.field;
    this.producers = site.producers;
    this.isStoredOtherwise = site.isStoredOtherwise === true;
  }
}

/** An undo action that is not run (#1621), while a node the flow can reach needs the value it would have given. */
export class SkippedUndoOutputNeededError extends HeldStepError {
  static override readonly code: string = "execution.hold.skipped-undo-output-needed";
  readonly undo: string;
  readonly needing: readonly string[];

  constructor(site: { readonly undo: string; readonly needing: readonly string[] }) {
    super(
      HoldReason.RequiredInputMissing,
      `node ${site.undo} is held: it is not run, because it would undo what another execution did, and ${site.needing.join(", ")} needs the value it would have given. Make that input optional, or end the side path without it`,
    );
    this.undo = site.undo;
    this.needing = site.needing;
  }
}

/** A value restored from a checkpoint written under another configuration fails its DTO. */
export class RestoredValueInvalidError extends HeldStepError {
  static override readonly code: string = "execution.hold.restored-value-invalid";
  readonly dto: string;
  /** The fields that fail, by path; never a value or the reason a validator gave. */
  readonly fields: readonly string[];
  readonly slot: string;

  constructor(site: {
    readonly dto: string;
    readonly slot: string;
    readonly fields: readonly string[];
  }) {
    super(
      HoldReason.RestoredValueInvalid,
      `the value of slot ${site.slot} restored from the checkpoint no longer fits ${site.dto} (${site.fields.join(", ") || "its shape"}) — the execution is held`,
    );
    this.dto = site.dto;
    this.slot = site.slot;
    this.fields = site.fields;
  }
}

/**
 * A provider served another model snapshot than the attested manifest sealed for the slot (#1461, decisions
 * 63 and 67): the reply was discarded before a tool or an effect saw it, its spend recorded. Names the slot
 * and the two snapshots — identifiers a provider reports, never a text or a value.
 */
export class ModelSnapshotMismatchError extends HeldStepError {
  static override readonly code: string = "model.snapshot-mismatch";
  readonly slot: string;
  readonly sealed: string;
  readonly served: string;

  constructor(site: { readonly slot: string; readonly sealed: string; readonly served: string }) {
    super(
      HoldReason.ModelSnapshotMismatch,
      `[model.snapshot-mismatch] ${site.slot}: the provider served ${site.served}, the attested build sealed ${site.sealed} — the reply was discarded and the execution is held; re-attest the build, roll the provider back, or start on purpose with the override`,
    );
    this.slot = site.slot;
    this.sealed = site.sealed;
    this.served = site.served;
  }
}

/**
 * An undo that did all it could while it is not known whether further actions took effect (#1850): their instance was lost
 * as they ran. The execution is held until a person has looked: names of actions, never a value.
 */
export class EffectOutcomeUnknownError extends HeldStepError {
  static override readonly code: string = "execution.hold.effect-outcome-unknown";
  readonly actions: readonly string[];
  /** Calls alone are in doubt: each has a record somebody settles, and the tree goes on by itself after that (#1843). */
  readonly areCalls: boolean;

  constructor(effects: readonly UnknownEffect[]) {
    super(HoldReason.EffectOutcomeUnknown, unknownEffectsText(effects));
    this.actions = effects.map((effect) => effect.name);
    this.areCalls = effects.every(isToSettle);
  }
}

/**
 * A step that ended while nobody knows whether calls it made were carried out (#1843): not a failure, for what follows a
 * failure — a side path, a retry, an undo — would do again what may be done. The execution is held until the calls are
 * settled. Names and ids of calls, never a value.
 */
export class CallOutcomeUnknownError extends HeldStepError {
  static override readonly code: string = "execution.hold.call-outcome-unknown";
  readonly calls: readonly UnknownCall[];

  constructor(calls: readonly UnknownCall[]) {
    super(HoldReason.EffectOutcomeUnknown, unknownEffectsText(calls), {
      cause: calls[0]?.error,
    });
    this.calls = calls;
  }
}
