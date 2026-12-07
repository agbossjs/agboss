/**
 * #1471: `@agboss/core/stores` carries what a store outside the core needs to keep the erasure and anonymisation rules the
 * in-core stores keep, and the four errors those rules raise are on the root entry too. Both API reports list every name.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as root from "../../src/index.js";
import * as stores from "../../src/stores/index.js";

/** The values the store-author SPI gained. */
const STORE_VALUES = [
  "holdShiftChange",
  "takenChange",
  "compactedRecordOf",
  "markedRecordOf",
  "endedStatuses",
  "matchesSearch",
  "ActorGuard",
  "actorIdsOf",
  "anonymisingMap",
  "rewrittenActors",
  "rootExecutionIdOf",
  "DEFAULT_TENANT_ID",
  "ActorShape",
  "PiiKeyPurpose",
  "dataMapOf",
  "blockKeyOf",
  "lookupHashesOfOpen",
  "selectorKeyOf",
  "dataMapProblemOf",
  "erasedByMap",
  "erasedOnSqlite",
  "erasingOn",
  "StoreHoldPoint",
] as const;

/** The held-tree cursor, on the root already: `/stores` re-exports the same functions. */
const CURSOR = ["heldCursorOf", "heldCursorParsed"] as const;

/** The errors of an erasure: on the root and on `/stores`, the same classes. */
const ERRORS = [
  "ErasureInProgressError",
  "ActorKeyMismatchError",
  "ActorKeyMissingError",
  "EffectErasedError",
] as const;

/** The types of the SPI, in the stores report only. */
const TYPES = ["HoldShift", "ActorGuardKeys", "RewriteBook", "RewriteRow", "ScopeKeys"] as const;

const report = (name: string): string =>
  readFileSync(new URL(`../../api/${name}.api.md`, import.meta.url), "utf8");

const declares = (text: string, name: string): boolean =>
  new RegExp(
    `^export (?:declare )?(?:abstract )?(?:class|function|interface|type|enum|const) ${name}\\b`,
    "mu",
  ).test(text);

describe("#1471: the store-author SPI of erasure and anonymisation", () => {
  it("exports each value from /stores, and none of them from the root", () => {
    for (const name of STORE_VALUES) {
      expect(stores, name).toHaveProperty(name);
      expect(root, name).not.toHaveProperty(name);
    }
  });

  it("exports the held-tree cursor from /stores as the root's own functions", () => {
    for (const name of CURSOR) expect(stores[name], name).toBe(root[name]);
  });

  it("exports each error from the root and from /stores as one class", () => {
    for (const name of ERRORS) {
      expect(root, name).toHaveProperty(name);
      expect(stores[name], name).toBe(root[name]);
    }
  });

  it("lists every name in the API reports", () => {
    const storesReport = report("agboss-stores");
    const rootReport = report("agboss");

    for (const name of [...STORE_VALUES, ...CURSOR, ...ERRORS, ...TYPES])
      expect(declares(storesReport, name), `${name} in the stores report`).toBe(true);
    for (const name of ERRORS)
      expect(declares(rootReport, name), `${name} in the root report`).toBe(true);
  });
});
