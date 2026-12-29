import { expect, it } from "vitest";
import { EvalStoreError } from "@agboss/core/eval";
import { cliErrorOf } from "../../src/cli/errors.js";

it("#1609: an eval refused because a component takes a listed store by its own class is the project's to fix, by its code", () => {
  const refusal = new EvalStoreError({
    component: "SpendReport",
    store: "OrderLedger",
    how: "injects OrderLedger by its own class",
  });

  expect(cliErrorOf(refusal)).toMatchObject({
    kind: "language",
    code: "eval.store-not-isolated",
    message: refusal.message,
  });
});
