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
import { DEFAULT_DRAIN_TIMEOUT } from "../../src/http/app-http-drain.js";
import { FACTS, QUICK, REQUEST, SQLITE, TARGETS } from "./facts.js";

const generated = (facts: DeployFacts, request: DeployRequest) => {
  const out = generateDeployment(facts, request);
  const read = readDeployment(out.files.map(({ path, content }) => ({ path, text: content })));
  return { out, read };
};

describe("#1617: agboss deploy generate", () => {
  it.each(TARGETS)("%s: the manifests pass the rules they are generated against", (target) => {
    for (const topology of ["unified", "split"] as const) {
      const { read } = generated(QUICK, { ...REQUEST, target, topology });
      expect(read.problems).toEqual([]);
      expect(checkDeployment(read.units, QUICK)).toEqual([]);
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

  it("Kubernetes: 5 s of pre-stop, the HTTP drain, the shutdownTimeout and 10 s to exit; liveness 90 s; readiness /readyz", () => {
    const { out, read } = generated(FACTS, REQUEST);
    const worker = read.units.find(({ role }) => role === ExecutionRole.Worker);
    expect(worker).toMatchObject({
      graceSeconds: 50,
      preStopSeconds: 5,
      liveness: { path: "/livez", periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 9 },
      readiness: { path: "/readyz", periodSeconds: 5, failureThreshold: 2 },
    });
    expect(out.files[1]?.content).toContain('- "--role"\n');
    expect(out.files[2]?.content).toContain("online-only");
  });

  it("ECS: the stopTimeout is the drain, the shutdownTimeout and 10 s, the health check the liveness probe", () => {
    const { read } = generated(FACTS, { ...REQUEST, target: DeployTarget.Ecs });
    expect(read.units.find(({ role }) => role === ExecutionRole.Worker)).toMatchObject({
      graceSeconds: 45,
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

  it("the grace is made of what the application and its HTTP runtime take, not of fixed numbers", () => {
    const graceOf = (facts: DeployFacts) => generated(facts, REQUEST).read.units[0]?.graceSeconds;

    // the drain the adapter really takes when serveAppHttp names none, then app.close's own whole timeout
    expect(graceOf({ ...FACTS, drainTimeoutMs: DEFAULT_DRAIN_TIMEOUT })).toBe(
      5 + DEFAULT_DRAIN_TIMEOUT / 1000 + 25 + 10,
    );
    expect(graceOf({ ...FACTS, drainTimeoutMs: 30_000 })).toBe(70);
    expect(graceOf({ ...FACTS, shutdownTimeoutMs: 5_500, drainTimeoutMs: 1_200 })).toBe(22);
  });

  it("Cloud Run: a drain and a shutdown over 8 s together are a warning, never silent, and none at 8 s", () => {
    const run = { ...REQUEST, target: DeployTarget.CloudRun };
    const about = (facts: DeployFacts) =>
      generateDeployment(facts, run).warnings.filter((text) => text.includes("Cloud Run"));

    expect(about(FACTS)).toHaveLength(1);
    expect(about(FACTS)[0]).toContain("the 10 s drainTimeout");
    expect(about(FACTS)[0]).toContain("the 25 s shutdownTimeout");
    expect(about(FACTS)[0]).toContain("8 s at most");
    expect(about(QUICK)).toEqual([]);
    expect(about({ ...QUICK, drainTimeoutMs: 3_001 })).toHaveLength(1);
    expect(generateDeployment(FACTS, REQUEST).warnings.join()).not.toContain("Cloud Run");
  });

  it("says that a shared database's settings and the keys are not in the manifests", () => {
    expect(generateDeployment(FACTS, REQUEST).warnings).toEqual([
      expect.stringContaining("no setting of the database and no key"),
    ]);
  });

  describe("SQLite on Kubernetes", () => {
    const request = { ...REQUEST, topology: "unified" as const, maxReplicas: 1 };

    it("writes no migration, and a claim the one pod mounts where the file is, replaced and never overlapped", () => {
      const { out, read } = generated(SQLITE, request);

      expect(out.files.map(({ path }) => path)).toEqual([
        "database-volume-claim.yaml",
        "all-deployment.yaml",
      ]);
      expect(out.files[0]?.content).toContain("kind: PersistentVolumeClaim");
      expect(out.files[0]?.content).toContain("name: orders-app-database");
      expect(out.files[1]?.content).toContain("claimName: orders-app-database");
      expect(out.files[1]?.content).toContain("type: Recreate");
      expect(read.units[0]?.storage).toEqual({
        mounts: ["/var/lib/orders"],
        environment: new Map(),
        overlapsOnUpdate: false,
      });
      expect([...read.problems, ...checkDeployment(read.units, SQLITE)]).toEqual([]);
    });

    it("warns that the data is on the claim, to be sized and backed up", () => {
      expect(generateDeployment(SQLITE, request).warnings).toEqual([
        expect.stringContaining("PersistentVolumeClaim orders-app-database (1Gi"),
      ]);
    });

    it("puts a file that a variable names on the volume, by that variable", () => {
      const facts = { ...SQLITE, sqliteFile: { variable: "ORDERS_DB" } };
      const { read } = generated(facts, request);

      expect(read.units[0]?.storage).toMatchObject({
        mounts: ["/data"],
        environment: new Map([["ORDERS_DB", "/data/agboss.db"]]),
      });
      expect(checkDeployment(read.units, facts)).toEqual([]);
    });

    it.each([
      ["a relative path", { path: "data/orders.db" }, "deploy.sqlite-path-unknown"],
      ["a file in the root folder", { path: "/orders.db" }, "deploy.sqlite-without-volume"],
      ["a temporary file", { isTemporary: true } as const, "deploy.sqlite-without-volume"],
    ])("%s cannot be put on it, and the check says so", (_name, sqliteFile, code) => {
      const facts = { ...SQLITE, sqliteFile };
      const { read } = generated(facts, request);

      expect(checkDeployment(read.units, facts).map((problem) => problem.code)).toEqual([code]);
    });

    it.each([DeployTarget.CloudRun, DeployTarget.Ecs])(
      "%s has no disk that outlives an instance: what is generated breaks the rule",
      (target) => {
        const facts = { ...QUICK, backend: "sqlite", sqliteFile: SQLITE.sqliteFile };
        const { out, read } = generated(facts, { ...request, target });

        expect(out.files).toHaveLength(1);
        expect(checkDeployment(read.units, facts).map(({ code }) => code)).toEqual([
          "deploy.sqlite-without-volume",
        ]);
      },
    );
  });

  describe("the migration Job", () => {
    const jobOf = (facts: DeployFacts, request: DeployRequest = REQUEST): string =>
      generated(facts, request).read.units.find(({ role }) => role === "migrate")?.name ?? "";

    it("has a name of its release: the version, and a digest of it and the image; the same for the same release", () => {
      expect(jobOf(FACTS)).toMatch(/^orders-app-migrate-1-2-3-build-[0-9a-f]{8}$/);
      expect(jobOf(FACTS)).toBe(jobOf(FACTS));
      expect(jobOf({ ...FACTS, applicationVersion: "1.2.4" })).not.toBe(jobOf(FACTS));
      // one version built twice: two images, two Jobs
      expect(jobOf(FACTS, { ...REQUEST, image: "orders:2" })).not.toBe(jobOf(FACTS));
      expect(jobOf({ ...FACTS, applicationVersion: "1.2.3-build" })).not.toBe(jobOf(FACTS));
    });

    it("is a name Kubernetes takes, however long the application's and the version are", () => {
      for (let length = 1; length <= 52; length += 1) {
        const facts = {
          ...FACTS,
          applicationName: "a".repeat(length),
          applicationVersion: `1.0.0-${"rc.1.".repeat(20)}`,
        };
        expect(jobOf(facts)).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])$/);
        expect(jobOf(facts)).not.toContain("--");
      }
    });

    it("is deleted a day after it finished", () => {
      const { out } = generated(FACTS, REQUEST);
      expect(out.files[2]?.content).toContain("ttlSecondsAfterFinished: 86400");
    });
  });

  it.each(["Заказы", "123", "a".repeat(53), ""])(
    "refuses an application name no platform takes: %s",
    (applicationName) => {
      expect(generateDeployment({ ...FACTS, applicationName }, REQUEST)).toEqual({
        files: [],
        warnings: [],
        problems: [expect.objectContaining({ code: "deploy.name-unusable", severity: "error" })],
      });
    },
  );

  it("takes a name of 52 characters", () => {
    expect(
      generateDeployment({ ...FACTS, applicationName: "a".repeat(52) }, REQUEST).problems,
    ).toEqual([]);
  });

  it("names the workloads and the image as a registry spells them", () => {
    expect(defaultImageOf(FACTS)).toBe("orders-app:1.2.3-build");
    const { read } = generated(FACTS, REQUEST);
    expect(read.units.map(({ name }) => name)).toEqual([
      "orders-app-ingress",
      "orders-app-worker",
      expect.stringMatching(/^orders-app-migrate-/),
    ]);
  });

  it("an ingress may rest at the replicas asked, zero included", () => {
    const { read } = generated(FACTS, { ...REQUEST, minReplicas: 0 });
    expect(read.units.map(({ minReplicas }) => minReplicas)).toEqual([0, 0, 1]);
  });
});
