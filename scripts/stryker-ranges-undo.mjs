// Split mutation shard definitions (under 200 code lines for eslint max-lines).
import { readFileSync } from "node:fs";

const PACKAGE = new URL("../packages/agboss/", import.meta.url);

/** The two halves of `file` split right before the line matching `marker`. */
function splitBefore(file, marker) {
  const lines = readFileSync(new URL(file, PACKAGE), "utf8").split("\n");
  const at = lines.findIndex((line) => line.startsWith(marker));
  if (at <= 0) throw new Error(`${file}: marker "${marker}" not found`);
  const end = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  return [`${file}:1-${String(at)}`, `${file}:${String(at + 1)}-${String(end)}`];
}

const UNKNOWN_EFFECTS_MARKER = "/** The tree's lists, in the order they were kept. */";
const [unknownEffectsHead, unknownEffectsKeep] = splitBefore(
  "src/flow/runtime/compensation/unknown-effects.ts",
  UNKNOWN_EFFECTS_MARKER,
);

/** The `undo-unknown` shard (split from `undo`, #1609: types, parsing, order, held undo). */
export function undoUnknownShard() {
  return {
    configFile: "vitest.mutation-undo-unknown.config.ts",
    mutate: [
      unknownEffectsHead,
      "src/flow/runtime/compensation/durable-order.ts",
      "src/flow/runtime/compensation/held-undo.ts",
    ],
  };
}

/** The `undo-unknown-keep` shard (split from `undo-unknown`, #1609: listing, deduplicating, keeping, telling). */
export function undoUnknownKeepShard() {
  return {
    configFile: "vitest.mutation-undo-unknown-keep.config.ts",
    mutate: [unknownEffectsKeep],
  };
}

/** The `undo-entries` shard (split from `undo`). */
export function undoEntriesShard() {
  return {
    configFile: "vitest.mutation-undo-entries.config.ts",
    mutate: [
      "src/flow/runtime/compensation/visit-entries.ts",
      "src/flow/runtime/compensation/checkpoint-entries.ts",
      "src/flow/runtime/compensation/entries-below.ts",
      "src/flow/runtime/compensation/visit-facts.ts",
      "src/flow/runtime/compensation/step-place.ts",
      "src/flow/runtime/compensation/lost-step.ts",
    ],
  };
}

/** The `undo-core` shard (split from `undo`, #1609: undo execution, timeout, action, lease). */
export function undoCoreShard() {
  return {
    configFile: "vitest.mutation-undo-core.config.ts",
    mutate: [
      "src/flow/runtime/compensation/undo.ts",
      "src/flow/runtime/compensation/undo-timeout.ts",
      "src/flow/runtime/compensation/undo-action.ts",
      "src/flow/runtime/compensation/undo-lease.ts",
    ],
  };
}

/** The `undo-marks` shard (split from `undo-core`, #1609). */
export function undoMarksShard() {
  return {
    configFile: "vitest.mutation-undo-marks.config.ts",
    mutate: ["src/flow/runtime/compensation/unwinding-marks.ts"],
  };
}

/** The `undo-registry` shard (split from `undo-core`, #1609). */
export function undoRegistryShard() {
  return {
    configFile: "vitest.mutation-undo-registry.config.ts",
    mutate: ["src/flow/runtime/compensation/registry.ts"],
  };
}
