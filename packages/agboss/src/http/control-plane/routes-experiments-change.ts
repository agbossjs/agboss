import { keyTextRuleOf } from "../../core/key-text-rule.js";
import { parsedChange, parsedInput } from "../../experiments/create-schema.js";
import type { ExperimentRecord } from "../../experiments/record.js";
import { BPS_PER_SLOT, ExperimentMode, FULL_BPS } from "../../experiments/types.js";
import { bodyOf } from "./body.js";
import { choiceField, invalidBody, numberField, selectorField } from "./mutation-input.js";
import { authorizeExperimentCreate, findAuthorizedExperiment } from "./routes-experiments.js";
import {
  pathValue,
  type Change,
  type ChangeResult,
  type ChangeRoute,
  type ChangeTarget,
  type RouteContext,
} from "./route-types.js";

/**
 * The mutating routes of `/control/v1/experiments` (#1665, ADR-0048): every change delegates to `app.experiments`
 * with no second logic. An `operator` manages single-tenant `profile-split` and `shadow-mirror`; `admin` is required
 * for `build-split` or `tenantScope: "*"`. Existing ids authorize from `ExperimentRepository.find` before body-field checks.
 */
const CREATE_KEYS = [
  "name",
  "workflow",
  "tenantScope",
  "mode",
  "stickyBy",
  "control",
  "variants",
  "promotionMode",
  "maxConcurrentShadows",
  "shadowQueueTtl",
  "maxDuration",
  "guardrails",
  "criteria",
  "ttl",
] as const;

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const targetOf = (
  experimentId: string,
  experiment: Pick<ExperimentRecord, "mode" | "tenantScope">,
  extra: ChangeTarget = {},
): ChangeTarget => ({
  experimentId,
  mode: experiment.mode,
  ...(experiment.tenantScope === "*" ? { tenantScope: "*" } : {}),
  ...extra,
});

const tenantOfExperiment = (tenantScope: string): { readonly tenantId?: string } =>
  tenantScope === "*" ? {} : { tenantId: tenantScope };

const statusResult = (updated: ExperimentRecord | undefined): ChangeResult =>
  updated === undefined ? {} : { status: updated.status };

const requireVariant = (body: Readonly<Record<string, unknown>>): string => {
  const variantId = selectorField(body, "variantId");
  if (variantId === undefined) throw invalidBody("variantId is required");
  return variantId;
};

const fromBpsOf = (body: Readonly<Record<string, unknown>>): number | undefined => {
  const value = numberField(body, "fromBps");
  if (value !== undefined && (value > FULL_BPS || value % BPS_PER_SLOT !== 0))
    throw invalidBody(
      `fromBps is a whole number of basis points from 0 to ${String(FULL_BPS)}, in steps of ${String(BPS_PER_SLOT)}`,
    );
  return value;
};

async function create(context: RouteContext): Promise<Change> {
  const body = await bodyOf(context.req, context.maxBody, CREATE_KEYS);
  const tenantScope = selectorField(body, "tenantScope");
  if (tenantScope === undefined) throw invalidBody("tenantScope is required");
  if (tenantScope !== "*" && keyTextRuleOf(tenantScope) !== undefined)
    throw invalidBody("tenantScope is not a valid tenant id");
  const mode = choiceField(body, "mode", Object.values(ExperimentMode));
  if (mode === undefined) throw invalidBody("mode is required");
  authorizeExperimentCreate(context, { mode, tenantScope });
  const workflow = selectorField(body, "workflow");
  if (workflow === undefined) throw invalidBody("workflow is required");
  const input = parsedInput(body);
  let created: { readonly experiment: ExperimentRecord } | undefined;
  return {
    ...tenantOfExperiment(tenantScope),
    target: {
      mode,
      ...(keyTextRuleOf(workflow) === undefined ? { workflow } : {}),
      ...(tenantScope === "*" ? { tenantScope: "*" } : {}),
    },
    result: (): ChangeResult =>
      created === undefined
        ? {}
        : { experimentId: created.experiment.experimentId, status: created.experiment.status },
    run: async () => {
      created = await context.app.experiments.create(input);
      return created;
    },
  };
}

const onExisting =
  (
    keys: readonly string[],
    planBody: (
      body: Readonly<Record<string, unknown>>,
      experimentId: string,
    ) => { readonly target?: ChangeTarget; readonly run: () => Promise<ExperimentRecord> },
  ) =>
  async (context: RouteContext): Promise<Change> => {
    const body = await bodyOf(context.req, context.maxBody, keys);
    const experimentId = pathValue(context, "experimentId");
    const experiment = await findAuthorizedExperiment(context, experimentId, true);
    const planned = planBody(body, experimentId);
    let updated: ExperimentRecord | undefined;
    return {
      ...tenantOfExperiment(experiment.tenantScope),
      target: targetOf(experimentId, experiment, planned.target),
      result: () => statusResult(updated),
      run: async () => {
        updated = await planned.run();
        return updated;
      },
    };
  };

export const EXPERIMENT_CHANGE_ROUTES: readonly ChangeRoute[] = [
  {
    method: "POST",
    path: "/experiments",
    capability: "operate",
    action: "experiments.create",
    plan: create,
  },
  {
    method: "POST",
    path: "/experiments/:experimentId/reweight",
    capability: "operate",
    action: "experiments.reweight",
    plan: (context) =>
      onExisting(["weights", "addVariants"], (body, id) => {
        if (body.weights !== undefined && !isPlainObject(body.weights))
          throw invalidBody("weights is an object mapping variant ids to basis points");
        if (body.addVariants !== undefined && !Array.isArray(body.addVariants))
          throw invalidBody("addVariants is a list of variant specifications");
        const change = parsedChange(body);
        const variantIds = [
          ...Object.keys(change.weights ?? {}),
          ...(change.addVariants ?? []).map((one) => one.variantId),
        ];
        return {
          ...(variantIds.length === 0 ? {} : { target: { variantIds } }),
          run: () => context.app.experiments.reweight(id, change),
        };
      })(context),
  },
  {
    method: "POST",
    path: "/experiments/:experimentId/step",
    capability: "operate",
    action: "experiments.step",
    plan: (context) =>
      onExisting(["variantId", "fromBps"], (body, id) => {
        const variantId = requireVariant(body);
        const fromBps = fromBpsOf(body);
        return {
          target: { variantId },
          run: () => context.app.experiments.step(id, variantId, fromBps),
        };
      })(context),
  },
  {
    method: "POST",
    path: "/experiments/:experimentId/promote",
    capability: "operate",
    action: "experiments.promote",
    plan: (context) =>
      onExisting(["variantId"], (body, id) => {
        const variantId = requireVariant(body);
        return {
          target: { variantId },
          run: () => context.app.experiments.promote(id, variantId),
        };
      })(context),
  },
  {
    method: "POST",
    path: "/experiments/:experimentId/abort",
    capability: "operate",
    action: "experiments.abort",
    plan: (context) =>
      onExisting(["variantId"], (body, id) => {
        const variantId = selectorField(body, "variantId");
        return {
          ...(variantId === undefined ? {} : { target: { variantId } }),
          run: () =>
            variantId === undefined
              ? context.app.experiments.abort(id)
              : context.app.experiments.abortVariant(id, variantId),
        };
      })(context),
  },
  {
    method: "POST",
    path: "/experiments/:experimentId/close",
    capability: "operate",
    action: "experiments.close",
    plan: (context) =>
      onExisting([], (_body, id) => ({ run: () => context.app.experiments.close(id) }))(context),
  },
];
