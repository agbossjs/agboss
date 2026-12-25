import { InterruptMode } from "../../app/interrupt-types.js";
import { bodyOf } from "./body.js";
import { ControlPlaneRefusal } from "./refusal.js";
import type { RouteContext } from "./route-types.js";
import { namedTenantOf, requireAllTenants } from "./scope.js";

/** What a change reads of its request (#1626): the body's own fields, and the tenant it names, which the caller must reach. */

/** A body the route does not take. */
export const invalidBody = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.body-invalid", message);

type Body = Readonly<Record<string, unknown>>;

/** `values` without the ones that are `undefined`: an option a request leaves out is absent, never `undefined`. */
export const given = <TValues extends object>(
  values: TValues,
): { [TKey in keyof TValues]?: Exclude<TValues[TKey], undefined> } =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as {
    [TKey in keyof TValues]?: Exclude<TValues[TKey], undefined>;
  };

/** The tenant a change names, or nothing. */
export interface NamedTenant {
  readonly tenantId?: string;
}

/** The body of a change with `keys` (and `tenantId`), and the tenant it names. */
export async function changeOf(
  context: RouteContext,
  keys: readonly string[],
): Promise<{ readonly body: Body; readonly tenant: NamedTenant }> {
  const body = await bodyOf(context.req, context.maxBody, ["tenantId", ...keys]);
  return { body, tenant: namedTenantOf(context, textField(body, "tenantId")) };
}

/** The body of a change in a tenant or every tenant (`tenantId`, or `allTenants: true`). */
export async function scopedChangeOf(
  context: RouteContext,
  keys: readonly string[],
): Promise<{ readonly body: Body; readonly scope: NamedTenant | { readonly allTenants: true } }> {
  const body = await bodyOf(context.req, context.maxBody, ["tenantId", "allTenants", ...keys]);
  const tenantId = textField(body, "tenantId");
  if (flagField(body, "allTenants") !== true)
    return { body, scope: namedTenantOf(context, tenantId) };
  if (tenantId !== undefined) throw invalidBody("tenantId and allTenants exclude each other");
  requireAllTenants(context);
  return { body, scope: { allTenants: true } };
}

/** A body field read as text, or absent. */
export function textField(body: Body, name: string): string | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== "string") throw invalidBody(`${name} is text`);
  return value;
}

/** A body field that selects what a change is about: text, and never an empty one — a selector a client lost is not "all". */
export function selectorField(body: Body, name: string): string | undefined {
  const value = textField(body, name);
  if (value === "") throw invalidBody(`${name} is empty: name one, or leave the field out`);
  return value;
}

/** A body field read as a flag, or absent. */
export function flagField(body: Body, name: string): boolean | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== "boolean")
    throw invalidBody(`${name} is true or false`);
  return value;
}

/** A body field read as a whole number, or absent. */
export function numberField(body: Body, name: string): number | undefined {
  const value = body[name];
  if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 0))
    throw invalidBody(`${name} is a whole number`);
  return value;
}

/** A body field read as a number above 0 and up to `max`, or absent. */
export function positiveField(body: Body, name: string, max = Infinity): number | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= max)
    return value;
  const bound = max === Infinity ? "" : ` and up to ${String(max)}`;
  throw invalidBody(`${name} is a number above 0${bound}`);
}

/** A body field read as one of `values`, or absent. */
export function choiceField<TValue extends string>(
  body: Body,
  name: string,
  values: readonly TValue[],
): TValue | undefined {
  const value = textField(body, name);
  const choice = values.find((one) => one === value);
  if (value !== undefined && choice === undefined)
    throw invalidBody(`${name} is one of ${values.join(", ")}`);
  return choice;
}

/** The `mode` of a stop or a pause: a text that merely resembles the gentle one never aborts the step in flight. */
export const modeField = (body: Body): { readonly mode?: InterruptMode } =>
  given({ mode: choiceField(body, "mode", Object.values(InterruptMode)) });

/** The fields of the thread's owner: the `ownerId` the operator names, `anyOwner`, the free-text `reason`. */
export const ownerFields = (
  body: Body,
): { readonly ownerId?: string; readonly anyOwner?: boolean; readonly reason?: string } =>
  given({
    ownerId: textField(body, "ownerId"),
    anyOwner: flagField(body, "anyOwner"),
    reason: textField(body, "reason"),
  });
