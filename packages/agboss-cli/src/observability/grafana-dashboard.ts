import { DEFAULT_DATASOURCE, type ObservabilityArtifactInputs } from "./inputs.js";
import { sectionsOf, type PanelSpec } from "./dashboard-panels.js";

const WIDTH = 12;
const HEIGHT = 8;

/** One section: its row at `y` and its panels two to a line below it; ids from `id`. */
export function sectionOf(
  title: string,
  specs: readonly PanelSpec[],
  at: { readonly id: number; readonly y: number },
  datasource: unknown,
): readonly unknown[] {
  const row = {
    id: at.id,
    type: "row",
    title,
    collapsed: false,
    gridPos: { h: 1, w: 24, x: 0, y: at.y },
  };
  const panels = specs.map((spec, index) => ({
    id: at.id + 1 + index,
    type: "timeseries",
    title: spec.title,
    datasource,
    fieldConfig: { defaults: { unit: spec.unit }, overrides: [] },
    targets: spec.targets.map((target, line) => ({
      expr: target.expr,
      legendFormat: target.legend,
      refId: String.fromCharCode(65 + line),
      datasource,
    })),
    gridPos: {
      h: HEIGHT,
      w: WIDTH,
      x: (index % 2) * WIDTH,
      y: at.y + 1 + Math.floor(index / 2) * HEIGHT,
    },
  }));
  return [row, ...panels];
}

/**
 * The Grafana dashboard of an application (#1612), as JSON: one row per section the application declares
 * (no RAG, no channel: no such rows), the cluster gauges `max`ed. Ids and places are by order and the
 * only time is Grafana's own window: the same input is the same bytes.
 */
export function buildGrafanaDashboard(input: ObservabilityArtifactInputs): string {
  const datasource = {
    type: "prometheus",
    uid: input.prometheusDatasourceUid ?? DEFAULT_DATASOURCE,
  };
  const panels: unknown[] = [];
  let at = { id: 1, y: 0 };
  for (const [title, specs] of sectionsOf(input)) {
    if (specs.length === 0) continue;
    panels.push(...sectionOf(title, specs, at, datasource));
    at = { id: at.id + 1 + specs.length, y: at.y + 1 + Math.ceil(specs.length / 2) * HEIGHT };
  }
  const slug = input.applicationName.replaceAll(/[^a-z0-9]+/gi, "-").toLowerCase();
  return `${JSON.stringify(
    {
      uid: `agboss-${slug}`,
      title: `AGBoss: ${input.applicationName}`,
      tags: ["agboss"],
      schemaVersion: 39,
      version: 1,
      refresh: "30s",
      time: { from: "now-6h", to: "now" },
      panels,
    },
    null,
    2,
  )}\n`;
}
