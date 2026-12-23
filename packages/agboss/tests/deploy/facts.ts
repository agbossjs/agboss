import type { DeployFacts, DeployRequest } from "../../src/deploy/index.js";
import { DeployTarget } from "../../src/deploy/index.js";

/** A shared PostgreSQL application with the default `shutdownTimeout` (25 s) and a pool of ten. */
export const FACTS: DeployFacts = {
  applicationName: "Orders App",
  applicationVersion: "1.2.3+build",
  shutdownTimeoutMs: 25_000,
  maxConcurrentSteps: 4,
  scaleToZero: false,
  backend: "postgres",
  poolSize: 10,
};

export const REQUEST: DeployRequest = {
  target: DeployTarget.Kubernetes,
  topology: "split",
  minReplicas: 1,
  maxReplicas: 4,
  image: "orders:1",
};

export const TARGETS = [DeployTarget.Kubernetes, DeployTarget.CloudRun, DeployTarget.Ecs] as const;
