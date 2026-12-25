import type { BuiltApp } from "../app/create-app.js";
import { withExecutionControl as byId } from "../app/tree-control.js";
import type { AssembledApplication } from "./assemble.js";
import { attachChannels } from "./channel-parts.js";
import { instanceAppOf } from "./compose-app.js";
import { boundScoringOf } from "./instance-scoring.js";

/** What an instance's app answers from, and the environment its judges are run in. */
export type ComposedSurface = Omit<Parameters<typeof instanceAppOf>[2], "reflectionScoring"> & {
  readonly processEnv: NodeJS.ProcessEnv;
};

/**
 * The application's own app over its started workflows: its `ReflectionScoring` is told of them (#1664), and its channels are
 * attached, so that what arrives counts on the instance's meters (#1612).
 */
export function composedOf(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  surface: ComposedSurface,
  channels: Omit<Parameters<typeof attachChannels>[2], "workflows">,
): ReturnType<typeof instanceAppOf> {
  const { processEnv, infrastructure } = surface;
  const reflectionScoring = boundScoringOf(assembled, { processEnv, infrastructure, workflows });
  const app = byId(
    instanceAppOf(assembled, workflows, { ...surface, reflectionScoring }),
    workflows,
  );
  attachChannels(app, assembled, { ...channels, workflows });
  return app;
}
