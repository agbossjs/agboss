import type { BudgetOverlay } from "../budgets/budget-overlay.js";
import type { PauseTargetOverlay } from "../channels/pause-targets.js";
import type { MemoryOverlay } from "../memory/memory.decorator.js";
import type { FilePolicyOverlay } from "../files/file-policy.js";
import { withScheduleOverlay, type ScheduleOverlay } from "../schedules/schedule-overlay.js";
import { withoutUndefined } from "../types/defined.js";
import type { LoadedProfile } from "./config-files.js";
import type {
  A2AAgentOverlay,
  A2AEndpointOverlay,
  McpServerOverlay,
  QueueFairnessOverlay,
} from "./overlay-types.js";

/** The named shelves of the profiles (budgets, memories, storages, mesh, pause targets), each folded left to right. */

/** What each memory keeps, later profiles winning per field. */
export function memoriesOf(
  layers: readonly LoadedProfile[],
): Readonly<Record<string, MemoryOverlay>> {
  const found: Record<string, MemoryOverlay> = {};
  for (const layer of layers)
    for (const [name, one] of Object.entries(layer.spec.memories ?? {}))
      found[name] = { ...found[name], ...one };
  return found;
}

/** What a shelf of named settings says, later profiles winning per field. */
export function foldedShelf<TOverlay extends object>(
  layers: readonly LoadedProfile[],
  shelf: "databaseStorages" | "mesh" | "channels",
): Readonly<Record<string, TOverlay>> {
  const found: Record<string, TOverlay> = {};
  for (const layer of layers) {
    const entries = layer.spec[shelf];
    // a class (`mesh`) or a list of classes (`channels`) replaces the application's own: no shelf of settings
    if (typeof entries !== "object" || Array.isArray(entries)) continue;
    for (const [name, one] of Object.entries(entries))
      found[name] = { ...found[name], ...one } as TOverlay;
  }
  return found;
}

/** What a shelf of pause targets says, later profiles winning per field. */
export function pauseTargetsOf(
  layers: readonly LoadedProfile[],
  shelf: "toolApprovals" | "externalTasks",
): Readonly<Record<string, PauseTargetOverlay>> {
  const found: Record<string, PauseTargetOverlay> = {};
  for (const layer of layers)
    for (const [name, one] of Object.entries(layer.spec[shelf] ?? {}))
      found[name] = { ...found[name], ...one };
  return found;
}

/** The limits of each budget, later profiles winning per limit. */
export function budgetsOf(
  layers: readonly LoadedProfile[],
): Readonly<Record<string, BudgetOverlay>> {
  const found: Record<string, BudgetOverlay> = {};
  for (const layer of layers)
    for (const [name, one] of Object.entries(layer.spec.budgets ?? {}))
      found[name] = { ...found[name], ...one };
  return found;
}

/** What each file policy allows, later profiles winning per field (the fetch pool per pool field). */
export function filePoliciesOf(
  layers: readonly LoadedProfile[],
): Readonly<Record<string, FilePolicyOverlay>> {
  const found: Record<string, FilePolicyOverlay> = {};
  for (const layer of layers)
    for (const [name, one] of Object.entries(layer.spec.filePolicies ?? {}))
      found[name] = {
        ...found[name],
        ...one,
        ...(one.fetchPool === undefined
          ? {}
          : { fetchPool: { ...found[name]?.fetchPool, ...one.fetchPool } }),
      };
  return found;
}

/** What each `@A2AEndpoint` keeps, later profiles winning per field (`ttl` per its two fields). */
export function a2aEndpointsOf(
  layers: readonly LoadedProfile[],
): Readonly<Record<string, A2AEndpointOverlay>> {
  const found: Record<string, A2AEndpointOverlay> = {};
  for (const layer of layers)
    for (const [name, one] of Object.entries(layer.spec.a2aEndpoints ?? {}))
      found[name] = { ttl: { ...found[name]?.ttl, ...one.ttl } };
  return found;
}

/** What each `@Schedule` does, later profiles winning per field and with their cadence whole. */
export function schedulesOf(
  layers: readonly LoadedProfile[],
): Readonly<Record<string, ScheduleOverlay>> {
  const found: Record<string, ScheduleOverlay> = {};
  for (const layer of layers)
    for (const [name, one] of Object.entries(layer.spec.schedules ?? {}))
      found[name] = withScheduleOverlay(found[name] ?? {}, one);
  return found;
}

/** What each `@A2AAgent` and `@McpServer` changes, later profiles winning per field. */
export function foldedSettings<TOverlay extends A2AAgentOverlay | McpServerOverlay>(
  layers: readonly LoadedProfile[],
  shelf: "a2aAgents" | "mcpServers",
): Readonly<Record<string, TOverlay>> {
  const found: Record<string, TOverlay> = {};
  for (const layer of layers)
    for (const [name, one] of Object.entries(layer.spec[shelf] ?? {}))
      found[name] = { ...found[name], ...one } as TOverlay;
  return found;
}

/**
 * `{ queueFairness }` as the profiles leave it, later ones winning per field; `{}` when none says (#1616). A field that is
 * `undefined` says nothing: folded in, it would take an earlier profile's or the declared cap away without a word.
 */
export function queueFairnessOf(layers: readonly LoadedProfile[]): {
  queueFairness?: QueueFairnessOverlay;
} {
  const given = layers.flatMap((layer) =>
    layer.spec.queueFairness === undefined ? [] : [withoutUndefined(layer.spec.queueFairness)],
  );
  return given.length === 0
    ? {}
    : { queueFairness: Object.assign({}, ...given) as QueueFairnessOverlay };
}
