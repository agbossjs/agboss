import type { HeldCommand } from "../../app/hold-types.js";
import { flagField, numberField, scopedChangeOf, textField } from "./mutation-input.js";
import type { Route, RouteContext } from "./route-types.js";

/** The bulk routes on held executions (#1626): lift or cancel what a selection names. The actor is the principal's. */

const KEYS = [
  "executionId",
  "threadId",
  "reason",
  "heldByBuildId",
  "limit",
  "operatorReason",
  "dryRun",
] as const;

const hold =
  (kind: "lift" | "cancel") =>
  async (context: RouteContext): Promise<unknown> => {
    const { body, scope } = await scopedChangeOf(context, KEYS);
    const asked = Object.fromEntries(
      Object.entries({
        executionId: textField(body, "executionId"),
        threadId: textField(body, "threadId"),
        reason: textField(body, "reason"),
        heldByBuildId: textField(body, "heldByBuildId"),
        operatorReason: textField(body, "operatorReason"),
        limit: numberField(body, "limit"),
        dryRun: flagField(body, "dryRun"),
      }).filter(([, value]) => value !== undefined),
    );
    const command = { ...asked, ...scope, actor: context.principal.actor } as HeldCommand;
    return kind === "lift" ? context.app.liftHold(command) : context.app.cancelHeld(command);
  };

export const HOLD_ROUTES: readonly Route[] = [
  {
    method: "POST",
    path: "/holds/lift",
    capability: "operate",
    audit: "holds.lift",
    handle: hold("lift"),
  },
  {
    method: "POST",
    path: "/holds/cancel",
    capability: "operate",
    audit: "holds.cancel",
    handle: hold("cancel"),
  },
];
