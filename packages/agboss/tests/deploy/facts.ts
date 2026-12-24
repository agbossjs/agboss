import type { DeployFacts, DeployRequest } from "../../src/deploy/index.js";
import { DeployTarget } from "../../src/deploy/index.js";

/** A shared PostgreSQL application with the default `shutdownTimeout` (25 s), the HTTP adapter's default drain (10 s) and a pool of ten. */
export const FACTS: DeployFacts = {
  applicationName: "Orders App",
  applicationVersion: "1.2.3+build",
  shutdownTimeoutMs: 25_000,
  drainTimeoutMs: 10_000,
  maxConcurrentSteps: 4,
  scaleToZero: false,
  backend: "postgres",
  poolSize: 10,
  sqliteFile: undefined,
};

/** What fits the 10 s of Cloud Run: 3 s of drain, 5 s of shutdown, 2 s to exit. */
export const QUICK: DeployFacts = { ...FACTS, drainTimeoutMs: 3_000, shutdownTimeoutMs: 5_000 };

/** The same application on a SQLite file on its volume. */
export const SQLITE: DeployFacts = {
  ...FACTS,
  backend: "sqlite",
  sqliteFile: { path: "/var/lib/orders/orders.db" },
};

export const REQUEST: DeployRequest = {
  target: DeployTarget.Kubernetes,
  topology: "split",
  minReplicas: 1,
  maxReplicas: 4,
  image: "orders:1",
};

export const TARGETS = [DeployTarget.Kubernetes, DeployTarget.CloudRun, DeployTarget.Ecs] as const;
