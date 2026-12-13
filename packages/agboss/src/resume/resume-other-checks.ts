import { incompatibilitiesOf } from "../federation/schema-compat.js";
import { reach } from "./resume-flow.js";
import { ResumeProblemCode } from "./resume-problems.js";
import {
  loopPolicyCeilings,
  loopPolicyWidened,
  problemsOf,
  type Check,
  type Site,
  type TreeCheck,
} from "./resume-site.js";

/**
 * Channels 2 to 6 of ADR-0043: the agent loop's call in flight and answer, the contexts, the open launches, the
 * routing the checkpoint depends on, the PII policies in effect and the ceilings.
 */

/** Channel 2: each tool's input as a call in flight holds it, and the answer variants `answeredWith` names. */
export const agentLoop: Check = (site) => {
  const was = site.oldNode.agent;
  if (was === undefined) return [];
  const now = site.newNode.agent;
  const gone = now === undefined ? [`${site.point.node} is no agent now`] : [];
  const tools = Object.entries(was.tools).flatMap(([tool, sent]) => {
    const received = now?.tools[tool];
    if (now === undefined) return [];
    if (received === undefined) return [`tool ${tool} is gone, a call of it may be in flight`];
    return incompatibilitiesOf(received, sent).map((reason) => `tool ${tool}: ${reason}`);
  });
  const variants = was.answerTools
    .filter((name) => now !== undefined && !now.answerTools.includes(name))
    .map((name) => `answer variant ${name} is gone`);
  return problemsOf(site, ResumeProblemCode.IncompatibleAgentLoop, [
    ...gone,
    ...tools,
    ...variants,
  ]);
};

/** Channel 3: the tenant's and the execution's context. */
export const contexts: TreeCheck = (site) =>
  problemsOf(
    site,
    ResumeProblemCode.IncompatibleContext,
    (["tenant", "execution"] as const).flatMap((level) =>
      incompatibilitiesOf(site.next.contexts[level], site.old.contexts[level]).map(
        (reason) => `the ${level} context: ${reason}`,
      ),
    ),
  );

type Launch = Site["old"]["launches"][number];

/** The launches an execution resting at the node may be inside: it is one of their branches, or after one. */
const openLaunches = (site: Site): readonly Launch[] =>
  site.old.launches.filter((launch) =>
    reach(
      site.old.edges,
      launch.targets,
      (edge) => edge.kind !== "join" && edge.kind !== "join-error",
    ).has(site.point.node),
  );

/** What changed in a launch whose tickets are open: a branch index names a place in the list, so the order is the identity. */
function launchReasons(was: Launch, now: Launch | undefined): readonly string[] {
  if (now === undefined) return ["is gone"];
  if (JSON.stringify(now.targets) !== JSON.stringify(was.targets))
    return [
      `its branches are ${now.targets.join(", ")} now; a ticket indexes ${was.targets.join(", ")}`,
    ];
  if (now.isPerItem !== was.isPerItem)
    return ["a launch over items is a launch over targets now, or the reverse"];
  if (now.quorum !== was.quorum) return ["its quorum changed"];
  if (now.arbiter !== was.arbiter)
    return [`its arbiter is ${now.arbiter ?? "none"} now, was ${was.arbiter ?? "none"}`];
  return [];
}

/** Channel 4: open launches, quorums and arbiters. */
export const launches: Check = (site) =>
  openLaunches(site).flatMap((was) =>
    problemsOf(
      site,
      ResumeProblemCode.IncompatibleLaunch,
      launchReasons(
        was,
        site.next.launches.find((one) => one.launcher === was.launcher),
      ).map((reason) => `launch of ${was.launcher}: ${reason}`),
    ),
  );

/** The side paths an execution resting at the node may be on. */
const handlersAround = (site: Site) =>
  site.old.errorHandlers.filter((handler) =>
    reach(site.old.edges, [handler.by]).has(site.point.node),
  );

/** Channel 5: the `.onError` side path the node is on, the routes of a router, a child's finish. */
export const routing: Check = (site) => {
  const handlers = handlersAround(site)
    .filter(
      (handler) =>
        !site.next.errorHandlers.some((one) => JSON.stringify(one) === JSON.stringify(handler)),
    )
    .map(
      (handler) =>
        `the .onError(${handler.error}) of ${handler.at} to ${handler.by} is gone or changed`,
    );
  const kept = new Set(site.newNode.routes);
  const routes = (site.oldNode.routes ?? [])
    .filter((route) => !kept.has(route))
    .map((route) => `route ${route} of ${site.point.node} is gone`);
  const { child } = site.oldNode;
  const now = site.newNode.child;
  const finishes =
    child === undefined ||
    (now?.workflow === child.workflow &&
      JSON.stringify(now.outputs) === JSON.stringify(child.outputs))
      ? []
      : [
          `the child workflow ${child.workflow} gives ${now?.outputs.join(", ") ?? "nothing"} now, the execution waits for ${child.outputs.join(", ")}`,
        ];
  return problemsOf(site, ResumeProblemCode.IncompatibleRouting, [
    ...handlers,
    ...routes,
    ...finishes,
  ]);
};

/** What the workflow hands down to the children it launches (#1150): checked for every workflow a tree rests in. */
export const handedDown: TreeCheck = (site) =>
  problemsOf(
    site,
    ResumeProblemCode.PiiPolicyChanged,
    site.old.piiHandedDown === site.next.piiHandedDown
      ? []
      : ["the PII policies the workflow hands down to its children changed"],
  );

/** Channel 6: the application's own file redactor and transcriber (#1269): another class reads or hides another thing in the same file. */
export const fileProcessors: Check = (site) =>
  problemsOf(
    site,
    ResumeProblemCode.PiiPolicyChanged,
    (["redactor", "transcriber"] as const)
      .filter((kind) => site.old.fileProcessors[kind] !== site.next.fileProcessors[kind])
      .map(
        (kind) =>
          `the file ${kind} is ${site.next.fileProcessors[kind] ?? "none"} now, was ${site.old.fileProcessors[kind] ?? "none"}`,
      ),
  );

/** Channel 6: the PII policies at the model of the node or of a node after it. */
export const piiPolicies: Check = (site) =>
  problemsOf(
    site,
    ResumeProblemCode.PiiPolicyChanged,
    [...reach(site.next.edges, [site.point.node])]
      .filter((name) => {
        const was = site.old.nodes[name];
        return was !== undefined && was.piiFingerprint !== site.next.nodes[name]?.piiFingerprint;
      })
      .map((name) => `${name}: the PII policies at its model changed`),
  );

/** A ceiling the execution may already be past: lower than the old one, or set where there was none. */
const tightened = (was: number | undefined, now: number | undefined): boolean =>
  now !== undefined && (was === undefined || now < was);

const say = (
  name: string,
  label: string,
  was: number | undefined,
  now: number | undefined,
): string =>
  `${name}${label} is ${String(now)} now, was ${was === undefined ? "unbounded" : String(was)}`;

/** Channel 6: the ceilings of the workflow itself. */
export const workflowLimits: TreeCheck = (site) =>
  problemsOf(
    site,
    ResumeProblemCode.TightenedLimit,
    (
      [
        ["maxSteps", site.old.limits.maxSteps, site.next.limits.maxSteps],
        ["maxDepth", site.old.limits.maxDepth, site.next.limits.maxDepth],
      ] as const
    )
      .filter(([, was, now]) => tightened(was, now))
      .map(([label, was, now]) => say("", label, was, now)),
  );

/** Channel 6: the ceilings of each node after the resting point. */
export const limits: Check = (site) => {
  const nodes = [...reach(site.next.edges, [site.point.node])].flatMap((name) => {
    const was = site.old.nodes[name];
    const now = site.next.nodes[name];
    // Stryker disable next-line ArrayDeclaration: equivalent: a text in the place of no rows is read as a row of letters, which no ceiling is tightened by
    if (was === undefined || now === undefined) return [];
    return [
      [`${name}: `, "maxVisits", was.maxVisits, now.maxVisits],
      [`${name}: `, "maxModelCalls", was.agent?.maxModelCalls, now.agent?.maxModelCalls],
      [`${name}: `, "maxToolCalls", was.agent?.maxToolCalls, now.agent?.maxToolCalls],
      ...loopPolicyCeilings(name, was.agent?.loopPolicy, now.agent?.loopPolicy),
    ] as const;
  });
  const widened = [...reach(site.next.edges, [site.point.node])].flatMap((name) =>
    loopPolicyWidened(
      name,
      site.old.nodes[name]?.agent?.loopPolicy,
      site.next.nodes[name]?.agent?.loopPolicy,
    ),
  );
  return problemsOf(site, ResumeProblemCode.TightenedLimit, [
    ...nodes
      .filter(([, , was, now]) => tightened(was, now))
      .map(([prefix, label, was, now]) => say(prefix, label, was, now)),
    ...widened,
  ]);
};
