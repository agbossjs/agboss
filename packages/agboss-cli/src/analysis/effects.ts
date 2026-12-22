import type { SourceComponent } from "./components.js";
import { ambientFindings, kindFindings } from "./effects/component.js";
import { serviceFindings } from "./effects/service.js";
import { simulateFindings } from "./effects/simulate.js";
import { pollFindings, readOnlyMcpFindings, writeFindings } from "./effects/writes.js";
import type { EffectFinding } from "./effects/model.js";
import type { SourceProject } from "./source-project.js";

/**
 * The effect checks that read source (#1459, on the source analysis of #997): what a service says it
 * does (`effect` on `@Injectable`, `@Port`, `@McpServer`, `@A2AAgent`, `new InjectionToken`) and what
 * a component's own code does against it — `effect.service-undeclared` (decisions 48 & 57),
 * `effect.ambient-io`, `effect.read-only-kind` (decision 73) and `effect.unprotected-write` — also what a channel's `poll()` reaches (#1492). A
 * service's statement is believed, as in the core rules; this module decides nothing about it.
 */

export type { EffectFinding } from "./effects/model.js";

/** Every effect finding of the project's components. */
export function effectFindingsOf(
  project: SourceProject,
  components: readonly SourceComponent[],
): readonly EffectFinding[] {
  return components.flatMap((component) => [
    ...serviceFindings(project, component),
    ...ambientFindings(project, component),
    ...kindFindings(project, component),
    ...readOnlyMcpFindings(project, component),
    ...writeFindings(project, component),
    ...pollFindings(project, component),
    ...simulateFindings(project, component),
  ]);
}
