import { invalidDto, type DtoIssue } from "../dto/errors.js";
import { checkedCallers } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { keyTextRuleOf } from "../core/errors.js";
import { refuseUnknownFields } from "./query-fields.js";
import type { SettleOutboundCallRequest } from "./settle-types.js";

/** The check of an operator's word on a call (#1843), before any store is read: never a value in an error. */

const DTO = "SettleOutboundCallRequest";
const FIELDS: ReadonlySet<string> = new Set([
  "tenantId",
  "id",
  "outcome",
  "result",
  "actor",
  "reason",
]);
const OUTCOMES: ReadonlySet<unknown> = new Set(["executed", "not-executed"]);
/** How long a reason may be, in characters. */
const LONGEST_REASON = 2000;

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const idIssue = (id: unknown): readonly DtoIssue[] =>
  isText(id) && keyTextRuleOf(id) === undefined
    ? []
    : [{ path: "id", reason: "a call is named by its idempotencyKey" }];

/** Whether `value` has a JSON text: no function, no cycle, no bigint. */
const isJson = (value: unknown): boolean => {
  // typed as a string, but none for a function or a symbol
  let text: unknown;
  try {
    text = JSON.stringify(value);
  } catch {
    // a cycle or a bigint: no text
  }
  return typeof text === "string";
};

const outcomeIssue = ({ outcome, result }: SettleOutboundCallRequest): readonly DtoIssue[] => {
  if (!OUTCOMES.has(outcome))
    return [{ path: "outcome", reason: 'an outcome is "executed" or "not-executed"' }];
  if (result === undefined) return [];
  if (outcome === "not-executed")
    return [{ path: "result", reason: "a call that was not carried out has no result" }];
  return isJson(result) ? [] : [{ path: "result", reason: "a result is plain JSON" }];
};

const reasonIssue = (reason: unknown): readonly DtoIssue[] =>
  isText(reason) && reason.length <= LONGEST_REASON
    ? []
    : [
        {
          path: "reason",
          reason: `a reason is a non-blank text of at most ${String(LONGEST_REASON)} characters`,
        },
      ];

const actorIssue = (actor: object | undefined): readonly DtoIssue[] =>
  actor !== undefined && isText(Reflect.get(actor, "id"))
    ? []
    : [{ path: "actor.id", reason: "an operator is named by a non-blank id" }];

/** `request`, checked, with the tenant it is about. */
export function checkedSettleRequest(
  request: SettleOutboundCallRequest & { readonly tenantId?: string },
): SettleOutboundCallRequest & { readonly tenantId: string } {
  const given: unknown = request;
  if (typeof given !== "object" || given === null)
    throw invalidDto({ dto: DTO, issues: [{ path: "", reason: "the request is an object" }] });
  refuseUnknownFields(DTO, request, FIELDS);
  const { tenantId = DEFAULT_TENANT_ID, actor } = request;
  checkedCallers(DTO, { tenantId, actor });
  const issues = [
    ...idIssue(request.id),
    ...outcomeIssue(request),
    ...reasonIssue(request.reason),
    ...actorIssue(actor),
  ];
  if (issues.length > 0) throw invalidDto({ dto: DTO, issues });
  return { ...request, tenantId };
}
