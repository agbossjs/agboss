import type { HeldChangeOutput, HeldCommand } from "../../app/hold-types.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import {
  choiceField,
  flagField,
  given,
  invalidBody,
  numberField,
  scopedChangeOf,
  selectorField,
  textField,
} from "./mutation-input.js";
import type { Change, ChangeResult, ChangeRoute, RouteContext } from "./route-types.js";

/** The bulk routes on held executions (#1626): lift or cancel what a selection names. The actor is the principal's. */

const KEYS = [
  "executionId",
  "threadId",
  "reason",
  "heldByBuildId",
  "all",
  "limit",
  "operatorReason",
  "dryRun",
] as const;

type Selection = Partial<
  Pick<HeldCommand, "executionId" | "threadId" | "reason" | "heldByBuildId">
>;

/** What the body selects: at least one selector, or `all: true` alone — a selector a client lost never reads as "every one". */
function selectionOf(body: Readonly<Record<string, unknown>>): Selection {
  const selection = given({
    executionId: selectorField(body, "executionId"),
    threadId: selectorField(body, "threadId"),
    reason: choiceField(body, "reason", Object.values(HoldReason)),
    heldByBuildId: selectorField(body, "heldByBuildId"),
  });
  const isAll = flagField(body, "all") === true;
  if (isAll === Object.keys(selection).length > 0)
    throw invalidBody("name what to select, or all: true for every held execution, one of them");
  return selection;
}

const hold =
  (kind: "lift" | "cancel") =>
  async (context: RouteContext): Promise<Change> => {
    const { body, scope } = await scopedChangeOf(context, KEYS);
    const selection = selectionOf(body);
    const command = {
      ...selection,
      ...given({
        operatorReason: textField(body, "operatorReason"),
        limit: numberField(body, "limit"),
        dryRun: flagField(body, "dryRun"),
      }),
      ...scope,
      actor: context.principal.actor,
    } as HeldCommand;
    let output: HeldChangeOutput | undefined;
    return {
      ...("tenantId" in scope ? { tenantId: scope.tenantId } : {}),
      target: {
        ...selection,
        ...(Object.keys(selection).length === 0 ? { all: true } : {}),
        ...("allTenants" in scope ? scope : {}),
      },
      isDryRun: command.dryRun === true,
      // a bulk call reports what it could not change, and answers all the same
      result: (): ChangeResult =>
        output === undefined ? {} : { matched: output.matched, changed: output.changed },
      run: async () => {
        output = await (kind === "lift"
          ? context.app.liftHold(command)
          : context.app.cancelHeld(command));
        return output;
      },
    };
  };

export const HOLD_ROUTES: readonly ChangeRoute[] = [
  {
    method: "POST",
    path: "/holds/lift",
    capability: "operate",
    action: "holds.lift",
    plan: hold("lift"),
  },
  {
    method: "POST",
    path: "/holds/cancel",
    capability: "operate",
    action: "holds.cancel",
    // Stryker disable next-line StringLiteral: hold only checks kind === "lift", so any other string runs cancelHeld
    plan: hold("cancel"),
  },
];
