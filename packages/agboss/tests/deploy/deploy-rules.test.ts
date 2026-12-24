import { describe, expect, it } from "vitest";
import {
  DeploySeverity,
  DeployTarget,
  checkDeployment,
  generateDeployment,
  manifestsOf,
  readDeployment,
  type DeployCheckOptions,
  type DeployFacts,
} from "../../src/deploy/index.js";
import { FACTS, QUICK, REQUEST, SQLITE } from "./facts.js";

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
  const read = readDeployment(manifestsOf(files).map((one) => ({ ...one, text: text(one.text) })));
  return [...read.problems, ...checkDeployment(read.units, facts, options)];
}
const codes = (problems: readonly { code: string }[]): string[] => problems.map(({ code }) => code);
const K8S = DeployTarget.Kubernetes;
const RUN = DeployTarget.CloudRun;
const ECS = DeployTarget.Ecs;

describe("#1617: agboss deploy check", () => {
  it("M2: eight replicas of each workload pass under a limit that holds them; a grace of 25 s and a limit of 60 are both said", () => {
    const { files } = generateDeployment(FACTS, { ...REQUEST, maxReplicas: 8 });
    const verdict = (maxDbConnections: number, grace: string) => {
      const edited = manifestsOf(files).map(({ path, text }) => ({
        path,
        text:
          path === "worker-deployment.yaml"
            ? text.replace("GracePeriodSeconds: 50", `GracePeriodSeconds: ${grace}`)
            : text,
      }));
      const { units, problems } = readDeployment(edited);
      return codes([...problems, ...checkDeployment(units, FACTS, { maxDbConnections })]);
    };
    // (8 + 8, and 2 + 2 more while an update runs) x 10
    expect(verdict(201, "50")).toEqual([]);
    expect(verdict(200, "50")).toEqual(["deploy.connection-budget-exceeded"]);
    expect(verdict(60, "25")).toEqual([
      "deploy.grace-period-too-short",
      "deploy.connection-budget-exceeded",
    ]);
  });

  it("passes the manifests it generates", () => {
    expect(check(K8S)).toEqual([]);
    expect(check(ECS)).toEqual([]);
    expect(check(RUN, [], QUICK)).toEqual([]);
  });

  it("[deploy.grace-period-too-short]: 50 s is enough for 5 + 10 + 25 + 10, 49 s is not", () => {
    expect(check(K8S)).toEqual([]);
    const short = check(K8S, [
      ["terminationGracePeriodSeconds: 50", "terminationGracePeriodSeconds: 49"],
    ]);
    expect(codes(short)).toEqual([
      "deploy.grace-period-too-short",
      "deploy.grace-period-too-short",
    ]);
    expect(short[0]).toMatchObject({
      severity: DeploySeverity.Error,
      file: "ingress-deployment.yaml",
    });
    expect(short[0]?.message).toContain("49 s");
    expect(short[0]?.message).toContain("50 s");
    expect(short[0]?.message).toContain(
      "5 s before the signal, the 10 s drainTimeout of serveAppHttp (--drain-timeout when it is another), the 25 s shutdownTimeout and 10 s to exit",
    );
  });

  it("[deploy.grace-period-too-short]: the pre-stop wait counts", () => {
    const grace = (seconds: number): [string, string] => [
      "terminationGracePeriodSeconds: 50",
      `terminationGracePeriodSeconds: ${String(seconds)}`,
    ];
    expect(codes(check(K8S, [grace(51), ["seconds: 5", "seconds: 6"]]))).toEqual([]);
    expect(codes(check(K8S, [grace(55), ["seconds: 5", "seconds: 11"]]))).toEqual([
      "deploy.grace-period-too-short",
      "deploy.grace-period-too-short",
    ]);
  });

  it("[deploy.grace-period-too-short]: an ECS stopTimeout of 45 s is enough, 44 s is not", () => {
    expect(codes(check(ECS, [['"stopTimeout": 45', '"stopTimeout": 44']]))).toEqual([
      "deploy.grace-period-too-short",
      "deploy.grace-period-too-short",
    ]);
  });

  it("[deploy.fargate-grace-above-platform-cap]: 120 s is the most", () => {
    const facts = { ...FACTS, shutdownTimeoutMs: 100_000 };
    expect(check(ECS, [], facts)).toEqual([]);
    const over = check(ECS, [], { ...FACTS, shutdownTimeoutMs: 101_000 });
    expect(codes(over)).toEqual([
      "deploy.fargate-grace-above-platform-cap",
      "deploy.fargate-grace-above-platform-cap",
    ]);
    expect(over[0]?.message).toContain("121 s");
    expect(codes(check(K8S, [], { ...FACTS, shutdownTimeoutMs: 101_000 }))).toEqual([]);
  });

  it("[deploy.cloud-run-grace-exceeded]: a drain and a shutdown of 8 s together fit, 8.001 s do not, and only on Cloud Run", () => {
    expect(check(RUN, [], QUICK)).toEqual([]);
    const over = check(RUN, [], { ...QUICK, shutdownTimeoutMs: 5_001 });
    expect(codes(over)).toEqual([
      "deploy.cloud-run-grace-exceeded",
      "deploy.cloud-run-grace-exceeded",
    ]);
    expect(over[0]?.message).toContain("the 3 s drainTimeout");
    expect(codes(check(K8S, [], { ...QUICK, shutdownTimeoutMs: 5_001 }))).toEqual([]);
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
    const wide = check(K8S, [], SQLITE, {}, "unified");
    expect(codes(wide)).toEqual(["deploy.sqlite-shared-across-pods"]);
    expect(wide[0]?.message).toContain("orders-app-all may run 4 replicas");
    const split = generateDeployment(SQLITE, { ...REQUEST, maxReplicas: 1 });
    const two = readDeployment(manifestsOf(split.files));
    const found = checkDeployment(two.units, SQLITE);
    expect(codes(found)).toEqual(["deploy.sqlite-shared-across-pods"]);
    expect(found[0]?.message).toContain("more than one workload");
    expect(found[0]?.file).toBe("worker-deployment.yaml");
    expect(codes(check(K8S, [], FACTS))).toEqual([]);
  });

  it("[deploy.request-billing-on-worker]: a worker billed by request, an ingress may be", () => {
    const facts = QUICK;
    const found = check(RUN, [['"false"', '"true"']], facts);
    expect(codes(found)).toEqual(["deploy.request-billing-on-worker"]);
    expect(found[0]?.file).toBe("worker-service.yaml");
    expect(codes(check(RUN, [['"true"', '"false"']], facts))).toEqual([]);
    expect(codes(check(K8S, [], facts))).toEqual([]);
  });

  it("[deploy.scale-to-zero-without-app-flag]: a worker at zero, only without deployment.scaleToZero", () => {
    const zero = (): [string, string] => ["replicas: 1", "replicas: 0"];
    const found = check(K8S, [zero()]);
    // no trigger reads the store either: a rule of its own (deploy-keda.test.ts)
    const unwoken = "deploy.scale-to-zero-missing-store-trigger";
    expect(codes(found)).toEqual(["deploy.scale-to-zero-without-app-flag", unwoken]);
    expect(found[0]?.file).toBe("worker-deployment.yaml");
    expect(codes(check(K8S, [zero()], { ...FACTS, scaleToZero: true }))).toEqual([unwoken]);
  });

  it("[deploy.connection-budget-exceeded]: every replica's pool at its most, and the migration's, under the limit", () => {
    // ingress 4 x 10, worker 4 x 10, and a pod more of each while an update runs (more than the migration's one)
    expect(check(K8S, [], FACTS, { maxDbConnections: 101 })).toEqual([]);
    const found = check(K8S, [], FACTS, { maxDbConnections: 100 });
    expect(codes(found)).toEqual(["deploy.connection-budget-exceeded"]);
    expect(found[0]?.message).toContain("100 connections (10 per instance)");
    expect(found[0]?.message).toContain("allows 100");
    expect(codes(check(K8S, [], FACTS))).toEqual([]);
    expect(
      codes(check(K8S, [], { ...FACTS, backend: "sqlite" }, { maxDbConnections: 1 })),
    ).not.toContain("deploy.connection-budget-exceeded");
    expect(
      codes(check(K8S, [], { ...FACTS, backend: undefined }, { maxDbConnections: 1 })),
    ).toEqual([]);
    expect(codes(check(K8S, [], { ...FACTS, poolSize: 2 }, { maxDbConnections: 21 }))).toEqual([]);
    expect(codes(check(K8S, [], { ...FACTS, poolSize: 2 }, { maxDbConnections: 20 }))).toEqual([
      "deploy.connection-budget-exceeded",
    ]);
  });
});

const file = (problems: readonly { file: string }[]): string | undefined => problems[0]?.file;
