import {
  CLOUD_RUN_GRACE_SECONDS,
  CLOUD_RUN_MAX_STOP_SECONDS,
  stopMsOf,
  type DeployFacts,
} from "./deploy-model.js";

/** Whether what an instance takes to stop is over what Cloud Run gives, which no manifest changes. */
export const isOverCloudRun = (facts: DeployFacts): boolean =>
  stopMsOf(facts) > CLOUD_RUN_MAX_STOP_SECONDS * 1000;

const secondsOf = (milliseconds: number): string => `${String(milliseconds / 1000)} s`;

/** The parts of a stop, for a message: each with where it is set. */
export const stopPartsOf = (facts: DeployFacts): string =>
  `the ${secondsOf(facts.drainTimeoutMs)} drainTimeout of serveAppHttp (--drain-timeout when it is another), the ${secondsOf(facts.shutdownTimeoutMs)} shutdownTimeout`;

/** Why the application does not stop in time on Cloud Run, and what makes it. */
export const cloudRunProblemOf = (facts: DeployFacts): string =>
  `Cloud Run stops an instance ${String(CLOUD_RUN_GRACE_SECONDS)} s after SIGTERM, and it needs ${stopPartsOf(facts)}: the two together are ${String(CLOUD_RUN_MAX_STOP_SECONDS)} s at most`;
