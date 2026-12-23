import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import {
  DeployTarget,
  checkDeployment,
  defaultImageOf,
  generateDeployment,
  readDeployment,
  type DeployFacts,
  type DeployRequest,
} from "../../src/deploy/index.js";
import { FACTS, REQUEST, TARGETS } from "./facts.js";

const generated = (facts: DeployFacts, request: DeployRequest) => {
  const out = generateDeployment(facts, request);
  const read = readDeployment(out.files.map(({ path, content }) => ({ path, text: content })));
  return { out, read };
};

describe("#1617: agboss deploy generate", () => {
  it.each(TARGETS)("%s: the manifests pass the rules they are generated against", (target) => {
    for (const topology of ["unified", "split"] as const) {
      const { read } = generated(
        { ...FACTS, shutdownTimeoutMs: 8_000 },
        { ...REQUEST, target, topology },
      );
      expect(read.problems).toEqual([]);
      expect(checkDeployment(read.units, { ...FACTS, shutdownTimeoutMs: 8_000 })).toEqual([]);
    }
  });

  it("is the same bytes on every run", () => {
    for (const target of TARGETS)
      expect(generateDeployment(FACTS, { ...REQUEST, target })).toEqual(
        generateDeployment(FACTS, { ...REQUEST, target }),
      );
  });

  it("writes an ingress and a worker, and the migration, for a split topology", () => {
    const { out, read } = generated(FACTS, REQUEST);
    expect(out.files.map(({ path }) => path)).toEqual([
      "ingress-deployment.yaml",
      "worker-deployment.yaml",
      "migration-job.yaml",
    ]);
    expect(read.units.map(({ role }) => role)).toEqual(["ingress", "worker", "migrate"]);
  });

  it("writes one workload that runs every duty for a unified topology", () => {
    const { out, read } = generated(FACTS, { ...REQUEST, topology: "unified" });
    expect(out.files.map(({ path }) => path)).toEqual([
      "all-deployment.yaml",
      "migration-job.yaml",
    ]);
    expect(read.units[0]).toMatchObject({ role: "all", minReplicas: 1, maxReplicas: 4 });
    expect(out.files[0]?.content).not.toContain("--role");
  });

  it("Kubernetes: 5 s of pre-stop, the shutdownTimeout and 10 s to drain; liveness 90 s; readiness /readyz", () => {
    const { out, read } = generated(FACTS, REQUEST);
    const worker = read.units.find(({ role }) => role === ExecutionRole.Worker);
    expect(worker).toMatchObject({
      graceSeconds: 40,
      preStopSeconds: 5,
      liveness: { path: "/livez", periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 9 },
      readiness: { path: "/readyz", periodSeconds: 5, failureThreshold: 2 },
    });
    expect(out.files[1]?.content).toContain('- "--role"\n');
    expect(out.files[2]?.content).toContain("online-only");
  });

  it("ECS: the stopTimeout is the shutdownTimeout and 10 s, the health check the liveness probe", () => {
    const { read } = generated(FACTS, { ...REQUEST, target: DeployTarget.Ecs });
    expect(read.units.find(({ role }) => role === ExecutionRole.Worker)).toMatchObject({
      graceSeconds: 35,
      preStopSeconds: 0,
      fargate: true,
      minReplicas: 1,
      maxReplicas: 4,
      liveness: { path: "/livez", periodSeconds: 10, failureThreshold: 9 },
    });
  });

  it("Cloud Run: an ingress is billed by request and a worker keeps its CPU", () => {
    const { read } = generated(FACTS, { ...REQUEST, target: DeployTarget.CloudRun });
    expect(read.units.map(({ role, cpuAlwaysAllocated }) => [role, cpuAlwaysAllocated])).toEqual([
      ["ingress", false],
      ["worker", true],
      ["migrate", undefined],
    ]);
  });

  it("Cloud Run: a shutdownTimeout over 8 s is a warning, never silent, and none at 8 s", () => {
    const over = generateDeployment(FACTS, { ...REQUEST, target: DeployTarget.CloudRun });
    expect(over.warnings).toHaveLength(1);
    expect(over.warnings[0]).toContain("25 s");
    expect(over.warnings[0]).toContain("8 s");
    const fits = generateDeployment(
      { ...FACTS, shutdownTimeoutMs: 8_000 },
      { ...REQUEST, target: DeployTarget.CloudRun },
    );
    expect(fits.warnings).toEqual([]);
    expect(generateDeployment(FACTS, REQUEST).warnings).toEqual([]);
  });

  it("writes no migration for SQLite, which the instance migrates as it opens", () => {
    const { out } = generated(
      { ...FACTS, backend: "sqlite" },
      { ...REQUEST, topology: "unified", maxReplicas: 1 },
    );
    expect(out.files.map(({ path }) => path)).toEqual(["all-deployment.yaml"]);
  });

  it("names the workloads and the image as a registry spells them", () => {
    expect(defaultImageOf(FACTS)).toBe("orders-app:1.2.3-build");
    const { read } = generated(FACTS, REQUEST);
    expect(read.units.map(({ name }) => name)).toEqual([
      "orders-app-ingress",
      "orders-app-worker",
      "orders-app-migrate",
    ]);
  });

  it("an ingress may rest at the replicas asked, zero included", () => {
    const { read } = generated(FACTS, { ...REQUEST, minReplicas: 0 });
    expect(read.units.map(({ minReplicas }) => minReplicas)).toEqual([0, 0, 1]);
  });
});
