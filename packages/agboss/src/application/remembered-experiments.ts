import type { InstanceExperiments } from "./instance-experiments.js";

const known = new WeakMap<object, () => InstanceExperiments | undefined>();

/** Remembers the online experiments of the instance `app` is of (#1665). */
export function rememberExperiments(
  app: object,
  experiments: () => InstanceExperiments | undefined,
): void {
  known.set(app, experiments);
}

/** The online experiments of the instance `app` is of: what an operator's calls (#1626) work with; `undefined` for no built instance. */
export const experimentsOfApp = (app: object): InstanceExperiments | undefined =>
  known.get(app)?.();
