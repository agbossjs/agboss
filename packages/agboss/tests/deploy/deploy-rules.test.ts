import { describe, expect, it } from "vitest";
import {
  DeploySeverity,
  DeployTarget,
  checkDeployment,
  generateDeployment,
  readDeployment,
  type DeployCheckOptions,
  type DeployFacts,
} from "../../src/deploy/index.js";
import { FACTS, REQUEST } from "./facts.js";

/** The generated manifests of `target`, each file changed by `edits` (text replaced), checked. */
function check(
  target: DeployTarget,
  edits: readonly (readonly [string, string])[] = [],
  facts: DeployFacts = FACTS,
  options: DeployCheckOptions = {},
  topology: "split" | "unified" = "split",
) {
  const { files } = generateDeployment(facts, { ...REQUEST, target, topology });
  const text = (content: string): string =>
    edits.reduce((now, [from, to]) => now.replaceAll(from, to), content);
  const read = readDeployment(files.map(({ path, content }) => ({ path, text: text(content) })));
  return [...read.problems, ...checkDeployment(read.units, facts, options)];
}
const codes = (problems: readonly { code: string }[]): string[] => problems.map(({ code }) => code);
const K8S = DeployTarget.Kubernetes;
const RUN = DeployTarget.CloudRun;
const ECS = DeployTarget.Ecs;

describe("#1617: agboss deploy check", () => {
  it("passes the manifests it generates", () => {
    expect(check(K8S)).toEqual([]);
    expect(check(ECS)).toEqual([]);
    expect(check(RUN, [], { ...FACTS, shutdownTimeoutMs: 8_000 })).toEqual([]);
  });

  it("[deploy.grace-period-too-short]: 40 s is enough for 5 + 25 + 10, 39 s is not", () => {
    expect(
      check(K8S, [["terminationGracePeriodSeconds: 40", "terminationGracePeriodSeconds: 40"]]),
    ).toEqual([]);
    const short = check(K8S, [
      ["terminationGracePeriodSeconds: 40", "terminationGracePeriodSeconds: 39"],
    ]);
    expect(codes(short)).toEqual([
      "deploy.grace-period-too-short",
      "deploy.grace-period-too-short",
    ]);
    expect(short[0]).toMatchObject({
      severity: DeploySeverity.Error,
      file: "ingress-deployment.yaml",
    });
    expect(short[0]?.message).toContain("39 s");
    expect(short[0]?.message).toContain("40 s");
    expect(short[0]?.message).toContain("5 s before the signal, the 25 s shutdownTimeout");
  });

  it("[deploy.grace-period-too-short]: the pre-stop wait counts", () => {
    const grace = (seconds: number): [string, string] => [
      "terminationGracePeriodSeconds: 40",
      `terminationGracePeriodSeconds: ${String(seconds)}`,
    ];
    expect(codes(check(K8S, [grace(41), ['"5"', '"6"']]))).toEqual([]);
    expect(codes(check(K8S, [grace(45), ['"5"', '"11"']]))).toEqual([
      "deploy.grace-period-too-short",
      "deploy.grace-period-too-short",
    ]);
  });

  it("[deploy.grace-period-too-short]: an ECS stopTimeout of 35 s is enough, 34 s is not", () => {
    expect(codes(check(ECS, [['"stopTimeout": 35', '"stopTimeout": 34']]))).toEqual([
      "deploy.grace-period-too-short",
      "deploy.grace-period-too-short",
    ]);
  });

  it("[deploy.fargate-grace-above-platform-cap]: 120 s is the most", () => {
    const facts = { ...FACTS, shutdownTimeoutMs: 110_000 };
    expect(check(ECS, [], facts)).toEqual([]);
    const over = check(ECS, [], { ...FACTS, shutdownTimeoutMs: 111_000 });
    expect(codes(over)).toEqual([
      "deploy.fargate-grace-above-platform-cap",
      "deploy.fargate-grace-above-platform-cap",
    ]);
    expect(over[0]?.message).toContain("121 s");
    expect(codes(check(K8S, [], { ...FACTS, shutdownTimeoutMs: 111_000 }))).toEqual([]);
  });

  it("[deploy.cloud-run-grace-exceeded]: 8 s fits, 8.001 s does not, and only on Cloud Run", () => {
    expect(check(RUN, [], { ...FACTS, shutdownTimeoutMs: 8_000 })).toEqual([]);
    const over = check(RUN, [], { ...FACTS, shutdownTimeoutMs: 8_001 });
    expect(codes(over)).toEqual([
      "deploy.cloud-run-grace-exceeded",
      "deploy.cloud-run-grace-exceeded",
    ]);
    expect(over[0]?.message).toContain("8.001 s");
    expect(codes(check(K8S, [], { ...FACTS, shutdownTimeoutMs: 8_001 }))).toEqual([]);
  });

  it("[deploy.liveness-shorter-than-takeover]: 60 s of misses is enough, 59 s is not; an ingress holds no lease", () => {
    const edit = (threshold: string): [string, string] => [
      "failureThreshold: 9",
      `failureThreshold: ${threshold}`,
    ];
    expect(check(K8S, [["periodSeconds: 10", "periodSeconds: 12"], edit("5")])).toEqual([]);
    const short = check(
      K8S,
      [["periodSeconds: 10", "periodSeconds: 10"], edit("5")],
      FACTS,
      {},
      "unified",
    );
    expect(codes(short)).toEqual(["deploy.liveness-shorter-than-takeover"]);
    expect(short[0]?.message).toContain("50 s (10 s x 5)");
    expect(codes(check(K8S, [edit("5")]))).toEqual(["deploy.liveness-shorter-than-takeover"]);
    expect(file(check(K8S, [edit("5")]))).toBe("worker-deployment.yaml");
    expect(codes(check(K8S, [["periodSeconds: 10", "periodSeconds: 6"], edit("10")]))).toEqual([]);
    expect(codes(check(K8S, [["periodSeconds: 10", "periodSeconds: 59"], edit("1")]))).toEqual([
      "deploy.liveness-shorter-than-takeover",
    ]);
  });

  it("[deploy.probe-path-mismatch]: the adapter's paths, liveness and readiness", () => {
    expect(
      codes(
        check(K8S, [
          ["/livez", "/health/live"],
          ["/readyz", "/health/ready"],
        ]),
      ),
    ).toEqual([]);
    const live = check(K8S, [["/livez", "/healthz"]]);
    expect(codes(live)).toEqual(["deploy.probe-path-mismatch", "deploy.probe-path-mismatch"]);
    expect(live[0]?.message).toContain("liveness probe asks /healthz");
    expect(codes(check(K8S, [["/readyz", "/ready"]]))[0]).toBe("deploy.probe-path-mismatch");
    expect(check(K8S, [["/readyz", "/ready"]])[0]?.message).toContain(
      "readiness probe asks /ready",
    );
    expect(codes(check(ECS, [["/livez", "/ping"]]))[0]).toBe("deploy.probe-path-mismatch");
  });

  it("[deploy.sqlite-shared-across-pods]: one workload at one replica only", () => {
    const sqlite = { ...FACTS, backend: "sqlite" };
    expect(check(K8S, [], sqlite, {}, "unified").map(({ code }) => code)).toContain(
      "deploy.sqlite-shared-across-pods",
    );
    const request = { ...REQUEST, topology: "unified" as const, maxReplicas: 1 };
    const one = readDeployment(
      generateDeployment(sqlite, request).files.map(({ path, content }) => ({
        path,
        text: content,
      })),
    );
    expect(checkDeployment(one.units, sqlite)).toEqual([]);
    const split = generateDeployment(sqlite, { ...request, topology: "split" });
    const two = readDeployment(split.files.map(({ path, content }) => ({ path, text: content })));
    const found = checkDeployment(two.units, sqlite);
    expect(codes(found)).toEqual(["deploy.sqlite-shared-across-pods"]);
    expect(found[0]?.message).toContain("more than one workload");
    expect(codes(check(K8S, [], FACTS))).toEqual([]);
  });

  it("[deploy.request-billing-on-worker]: a worker billed by request, an ingress may be", () => {
    const facts = { ...FACTS, shutdownTimeoutMs: 8_000 };
    const found = check(RUN, [['"false"', '"true"']], facts);
    expect(codes(found)).toEqual(["deploy.request-billing-on-worker"]);
    expect(found[0]?.file).toBe("worker-service.yaml");
    expect(codes(check(RUN, [['"true"', '"false"']], facts))).toEqual([]);
    expect(codes(check(K8S, [], facts))).toEqual([]);
  });

  it("[deploy.scale-to-zero-without-app-flag]: a worker at zero, only without deployment.scaleToZero", () => {
    const zero = (): [string, string] => ["replicas: 1", "replicas: 0"];
    const found = check(K8S, [zero()]);
    expect(codes(found)).toEqual(["deploy.scale-to-zero-without-app-flag"]);
    expect(found[0]?.file).toBe("worker-deployment.yaml");
    expect(codes(check(K8S, [zero()], { ...FACTS, scaleToZero: true }))).toEqual([]);
    expect(
      codes(
        check(RUN, [['minScale": "1"', 'minScale": "0"']], { ...FACTS, shutdownTimeoutMs: 8_000 }),
      ),
    ).toEqual([]);
  });

  it("[deploy.connection-budget-exceeded]: every replica's pool at its most, and the migration's, under the limit", () => {
    // ingress 4 x 10, worker 4 x 10, migration 1 x 10
    expect(check(K8S, [], FACTS, { maxDbConnections: 91 })).toEqual([]);
    const found = check(K8S, [], FACTS, { maxDbConnections: 90 });
    expect(codes(found)).toEqual(["deploy.connection-budget-exceeded"]);
    expect(found[0]?.message).toContain("90 connections (10 per instance)");
    expect(found[0]?.message).toContain("allows 90");
    expect(codes(check(K8S, [], FACTS))).toEqual([]);
    expect(
      codes(check(K8S, [], { ...FACTS, backend: "sqlite" }, { maxDbConnections: 1 })),
    ).not.toContain("deploy.connection-budget-exceeded");
    expect(
      codes(check(K8S, [], { ...FACTS, backend: undefined }, { maxDbConnections: 1 })),
    ).toEqual([]);
    expect(codes(check(K8S, [], { ...FACTS, poolSize: 2 }, { maxDbConnections: 19 }))).toEqual([]);
    expect(codes(check(K8S, [], { ...FACTS, poolSize: 2 }, { maxDbConnections: 18 }))).toEqual([
      "deploy.connection-budget-exceeded",
    ]);
  });

  it("reads a ScaledObject's bounds over the Deployment's", () => {
    const { files } = generateDeployment(FACTS, { ...REQUEST, topology: "unified" });
    const scaled = [
      "apiVersion: keda.sh/v1alpha1",
      "kind: ScaledObject",
      "metadata:",
      "  name: orders-app-all",
      "spec:",
      "  scaleTargetRef:",
      "    name: orders-app-all",
      "  minReplicaCount: 0",
      "  maxReplicaCount: 20",
    ].join("\n");
    const read = readDeployment([
      ...files.map(({ path, content }) => ({ path, text: content })),
      { path: "scaled.yaml", text: scaled },
    ]);
    expect(read.units[0]).toMatchObject({ minReplicas: 0, maxReplicas: 20 });
    expect(codes(checkDeployment(read.units, FACTS))).toEqual([
      "deploy.scale-to-zero-without-app-flag",
    ]);
  });

  it("[deploy.manifest-unreadable] and [deploy.no-workload]", () => {
    const bad = readDeployment([{ path: "x.yaml", text: "run: |\n  hi\n" }]);
    expect(bad.problems).toHaveLength(1);
    expect(bad.problems[0]).toMatchObject({ code: "deploy.manifest-unreadable", file: "x.yaml" });
    expect(bad.problems[0]?.message).toContain("x.yaml is not a manifest agboss reads");
    const none = readDeployment([{ path: "svc.yaml", text: "kind: Service\napiVersion: v1\n" }]);
    expect(none.problems[0]).toMatchObject({ code: "deploy.no-workload", file: "svc.yaml" });
    expect(readDeployment([]).problems[0]?.file).toBe("");
  });

  it("reads the role from the arguments when no label says it, and defaults to every duty", () => {
    const text = (extra: string): string =>
      `kind: Deployment\nmetadata:\n  name: a\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n${extra}`;
    const role = (extra: string) =>
      readDeployment([{ path: "a.yaml", text: text(extra) }]).units[0]?.role;
    expect(role("          args: [--role, worker]")).toBe("worker");
    expect(role("          args: [--role, nonsense]")).toBe("all");
    expect(role("          image: x")).toBe("all");
  });
});

const file = (problems: readonly { file: string }[]): string | undefined => problems[0]?.file;
