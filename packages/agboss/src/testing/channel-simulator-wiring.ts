import type { AssembledApplication } from "../application/assemble.js";
import { channelTargetOf, listedClassesOf } from "../channels/pause-targets.js";
import type { Class, ServiceEntry } from "../components/injection.js";
import { ChannelSimulator } from "./channel-simulator.js";
import { bindingsOf, type ServiceBindings } from "./services.js";

/**
 * What `testWith` binds in the container, with the channel simulator (#1622): the services it was
 * given, each `ChannelSimulator.for(…)` made this test's own, and — for `simulateChannels` — the
 * application's `@Channel` classes replaced by simulated ones, under the real class and its target.
 */

interface SimulatedOptions {
  readonly simulateChannels?: boolean | readonly Class[] | undefined;
  readonly services?: readonly ServiceEntry[] | undefined;
}

const isClass = (entry: ServiceEntry): entry is Class => typeof entry === "function";

/** The application's listed channel classes. */
const channelsOf = (assembled: Pick<AssembledApplication, "modules">): readonly Class[] =>
  listedClassesOf(assembled.modules).filter((cls) => channelTargetOf(cls) !== undefined);

/** Whether `simulateChannels` asks for `channel`: all of them, or the channel classes and pause targets listed. */
const isAsked = (wanted: boolean | readonly Class[] | undefined, channel: Class): boolean => {
  if (wanted === undefined || wanted === false) return false;
  const target = channelTargetOf(channel);
  return (
    wanted === true || wanted.includes(channel) || (target !== undefined && wanted.includes(target))
  );
};

export function channelBindingsOf(
  options: SimulatedOptions,
  assembled: Pick<AssembledApplication, "modules">,
  simulator: ChannelSimulator,
): ServiceBindings {
  const given = options.services ?? [];
  const made = given.filter(
    (entry): entry is Class => isClass(entry) && ChannelSimulator.isSimulated(entry),
  );
  const forTargets = new Map(
    made.map((cls) => [channelTargetOf(cls), simulator.simulate(cls)] as const),
  );
  const services = given.map((entry) =>
    isClass(entry) && made.includes(entry) ? simulator.simulate(entry) : entry,
  );
  const replacements = new Map<Class, Class>();
  for (const channel of channelsOf(assembled)) {
    const target = channelTargetOf(channel);
    const own = forTargets.get(target);
    // a `for` class stands in for the application's own channels of its target: they are never built
    if (own !== undefined) replacements.set(channel, own);
    else if (isAsked(options.simulateChannels, channel)) {
      replacements.set(channel, simulator.simulate(channel));
      if (target !== undefined) replacements.set(target, simulator.simulate(channel));
    }
  }
  const bound = bindingsOf(services);
  return { values: bound.values, replacements: new Map([...replacements, ...bound.replacements]) };
}
