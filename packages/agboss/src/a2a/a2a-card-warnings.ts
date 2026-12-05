import { componentOf } from "../components/metadata.js";
import type { AssemblyWarning, WarningSources } from "../application/start-log.js";
import {
  skillOptionsOf,
  startsOfEndpoint,
  type A2AEndpointMeta,
} from "./a2a-endpoint.decorator.js";
import { declarationOf } from "../flow/decorators/declaration.js";

/**
 * An assembly warning about what an application's A2A side says (#812, design §4.4), read from the
 * decorators. (`[a2a.unpriced-foreign-peer]`, once the second, is an error since #1455: it is checked
 * with the agent's other declarations in `a2a-rules.ts`.)
 *
 * - `[a2a.skill-tags]`: an exported skill with no `tags` of its own. The card still carries one —
 *   the application's name — so it is only a warning: a caller that searches by tag finds nothing
 *   specific.
 */

/** The skills of an `@A2AEndpoint` that name no tag of their own, by start name. */
function untaggedSkillsOf(meta: A2AEndpointMeta): readonly string[] {
  return startsOfEndpoint(meta).flatMap((start) => {
    const name = declarationOf(start)?.options.name;
    if (name === undefined) return [];
    const tags = skillOptionsOf(meta, name)?.tags;
    return tags === undefined || tags.length === 0 ? [name] : [];
  });
}

function skillTagWarnings(sources: WarningSources): AssemblyWarning[] {
  const application = sources.name ?? "the application";
  return (sources.endpoints ?? []).flatMap((expose) => {
    const component = componentOf(expose);
    if (component?.kind !== "a2a-endpoint") return [];
    const { meta } = component;
    return untaggedSkillsOf(meta).map((skill) => ({
      code: "a2a.skill-tags",
      message: `${meta.name} lists the skill ${skill} with no tags — its card says [${application}]; name some in @A2AEndpoint({ skills: [{ start: <the start>, tags }] })`,
    }));
  });
}

/** `[a2a.skill-tags]` of an application. */
export function a2aCardWarningsOf(sources: WarningSources): AssemblyWarning[] {
  return skillTagWarnings(sources);
}
