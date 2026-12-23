import { bodyOf } from "./body.js";
import { ControlPlaneRefusal } from "./refusal.js";
import type { RouteContext } from "./route-types.js";
import { scopeOf, tenantOf } from "./scope.js";

/** What a change reads of its request (#1626): the body's own fields, and the tenant it names, which the caller must reach. */

const invalid = (message: string): ControlPlaneRefusal =>
  new ControlPlaneRefusal(400, "control.body-invalid", message);

/** The body of a change with `keys` (and `tenantId`), and the tenant it acts in. */
export async function changeOf(
  context: RouteContext,
  keys: readonly string[],
): Promise<{ readonly body: Record<string, unknown>; readonly tenantId: string }> {
  const body = await bodyOf(context.req, context.maxBody, ["tenantId", ...keys]);
  if (body.tenantId !== undefined && typeof body.tenantId !== "string")
    throw invalid("tenantId is text");
  const { tenantId: named, ...rest } = body;
  return { body: rest, tenantId: tenantOf(context, named as string | undefined) };
}

/** The body of a change in a tenant or every tenant (`tenantId`, or `allTenants: true`). */
export async function scopedChangeOf(
  context: RouteContext,
  keys: readonly string[],
): Promise<{ readonly body: Record<string, unknown>; readonly scope: ReturnType<typeof scopeOf> }> {
  const body = await bodyOf(context.req, context.maxBody, ["tenantId", "allTenants", ...keys]);
  const { tenantId, allTenants, ...rest } = body;
  const params = new URLSearchParams();
  if (tenantId !== undefined) params.set("tenantId", textField(body, "tenantId") ?? "");
  if (allTenants !== undefined) params.set("allTenants", String(flagField(body, "allTenants")));
  return { body: rest, scope: scopeOf({ ...context, query: params }) };
}

/** A body field read as text, or absent. */
export function textField(
  body: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== "string") throw invalid(`${name} is text`);
  return value;
}

/** A body field read as a flag, or absent. */
export function flagField(
  body: Readonly<Record<string, unknown>>,
  name: string,
): boolean | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== "boolean") throw invalid(`${name} is true or false`);
  return value;
}

/** A body field read as a whole number, or absent. */
export function numberField(
  body: Readonly<Record<string, unknown>>,
  name: string,
): number | undefined {
  const value = body[name];
  if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 0))
    throw invalid(`${name} is a whole number`);
  return value;
}

/** A body field with the fields of the thread's owner: the `ownerId` the operator names, `anyOwner`, the free-text `reason`. */
export function ownerFields(body: Readonly<Record<string, unknown>>): {
  readonly ownerId?: string;
  readonly anyOwner?: boolean;
  readonly reason?: string;
} {
  const ownerId = textField(body, "ownerId");
  const anyOwner = flagField(body, "anyOwner");
  const reason = textField(body, "reason");
  return {
    ...(ownerId === undefined ? {} : { ownerId }),
    ...(anyOwner === undefined ? {} : { anyOwner }),
    ...(reason === undefined ? {} : { reason }),
  };
}
