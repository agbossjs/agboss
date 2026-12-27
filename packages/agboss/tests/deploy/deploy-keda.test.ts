/**
 * #1617 AC2, #786: what wakes a worker at zero. With no instance alive nobody reads the store but the autoscaler, so a workload
 * that runs the background duties and may be at zero needs a KEDA trigger on the store; and a trigger's threshold is the steps one instance runs.
 */
import { describe, expect, it } from "vitest";
import {
  checkDeployment,
  DeployTarget,
  generateDeployment,
  manifestsOf,
  readDeployment,
  type DeployFacts,
} from "../../src/deploy/index.js";
import { FACTS, QUICK, REQUEST } from "./facts.js";

const ZERO: DeployFacts = {
  ...FACTS,
  backend: "postgres",
  scaleToZero: true,
  maxConcurrentSteps: 4,
};

const POSTGRES = '{ type: postgresql, metadata: { targetQueryValue: "4", query: q } }';
const PROMETHEUS = '{ type: prometheus, metadata: { threshold: "4", query: q } }';

const scaled = (triggers: string, spec = "minReplicaCount: 0", target = "orders-app-worker") => `
kind: ScaledObject
metadata: { name: scaler }
spec:
  scaleTargetRef: { name: ${target} }
  ${spec}
  triggers: [${triggers}]
`;

/** The generated split deployment with `scaler` beside it, checked. */
function check(scaler: string, facts: DeployFacts = ZERO) {
  const files = manifestsOf(generateDeployment(FACTS, REQUEST).files);
  const read = readDeployment([...files, { path: "scaled.yaml", text: scaler }]);
  const problems = [...read.problems, ...checkDeployment(read.units, facts)];
  return {
    problems,
    found: problems.map(({ code, severity }) => `${severity} ${code}`),
  };
}
const MISSING = "error deploy.scale-to-zero-missing-store-trigger";
const UNPROVEN = "unverified deploy.wake-query-not-verified";
const MISMATCH = "warning deploy.keda-threshold-mismatch";
const UNREADABLE = "error deploy.field-unreadable";

const CPU = '{ type: cpu, metadata: { value: "60" } }';

describe("#1617 AC2: [deploy.scale-to-zero-missing-store-trigger]", () => {
  it("a worker at zero with a trigger on its store is no error, but its query is not verified", () => {
    expect(check(scaled(POSTGRES)).found).toEqual([UNPROVEN]);
    // the gauge scales it out, the store wakes it
    expect(check(scaled(`${PROMETHEUS}, ${POSTGRES}`)).found).toEqual([UNPROVEN]);
  });

  it.each([
    ["no trigger", ""],
    ["the clock alone", "{ type: cron, metadata: { start: a } }"],
    ["what no instance uses at zero", `${CPU}, { type: memory, metadata: { value: "60" } }`],
  ])("with %s it is an error", (_name, triggers) => {
    const { found, problems } = check(scaled(triggers));
    expect(found).toEqual([MISSING]);
    expect(problems[0]?.message).toContain("orders-app-worker");
    expect(problems[0]?.message).toContain("application's store (postgres): cpu");
    expect(problems[0]?.file).toBe("worker-deployment.yaml");
    const noBackend = check(scaled(triggers), { ...ZERO, backend: undefined });
    expect(noBackend.problems[0]?.message).toContain("application's store: cpu");
  });

  it.each([
    ["prometheus", PROMETHEUS],
    ["external", "{ type: external, metadata: { scalerAddress: a } }"],
    ["external-push", "{ type: external-push, metadata: { scalerAddress: a } }"],
    ["metrics-api", "{ type: metrics-api, metadata: { url: a } }"],
    ["mysql", '{ type: mysql, metadata: { queryValue: "4" } }'],
    ["kafka", "{ type: kafka, metadata: { topic: a } }"],
  ])(
    "a %s trigger may see the store: not verified, also beside one that cannot",
    (type, trigger) => {
      for (const triggers of [trigger, `${CPU}, ${trigger}`]) {
        const { found, problems } = check(scaled(triggers));
        expect(found).toEqual([UNPROVEN]);
        expect(problems[0]?.message).toContain(type);
        expect(problems[0]?.message).toContain("a minimum of 1");
      }
    },
  );

  it("an autoscaler paused at zero holds the worker there; paused at two it does not", () => {
    const paused = (replicas: string) =>
      check(
        scaled(POSTGRES, "minReplicaCount: 1").replace(
          "{ name: scaler }",
          `{ name: scaler, annotations: { autoscaling.keda.sh/paused-replicas: "${replicas}" } }`,
        ),
      );
    expect(paused("0").found).toEqual([MISSING]);
    expect(paused("0").problems[0]?.message).toContain("paused-replicas");
    expect(paused("2").found).toEqual([]);
  });

  it("idleReplicaCount 0 is zero, whatever the minimum is", () => {
    const idle = "minReplicaCount: 2\n  idleReplicaCount: 0";
    expect(check(scaled(CPU, idle)).found).toEqual([MISSING]);
    expect(check(scaled(POSTGRES, idle)).found).toEqual([UNPROVEN]);
    expect(check(scaled(POSTGRES, idle), { ...ZERO, scaleToZero: false }).found).toEqual([
      "error deploy.scale-to-zero-without-app-flag",
      UNPROVEN,
    ]);
  });

  it("a worker kept at one needs none, nor does an ingress at zero: a request wakes it", () => {
    expect(check(scaled(PROMETHEUS, "minReplicaCount: 1")).found).toEqual([]);
    expect(check(scaled(CPU, "minReplicaCount: 0", "orders-app-ingress")).found).toEqual([]);
  });

  it.each([
    ["mysql", '{ type: mysql, metadata: { queryValue: "4" } }'],
    ["mongodb", '{ type: mongodb, metadata: { queryValue: "4" } }'],
  ])("the trigger of %s", (backend, trigger) => {
    expect(check(scaled(trigger), { ...ZERO, backend }).found).toEqual([UNPROVEN]);
    expect(check(scaled(CPU), { ...ZERO, backend }).found).toEqual([MISSING]);
  });

  it("a backend agboss does not know, the same", () => {
    const facts = { ...ZERO, backend: "fixture-sql" };
    expect(check(scaled(POSTGRES), facts).found).toEqual([UNPROVEN]);
    expect(check(scaled(CPU), facts).found).toEqual([MISSING]);
  });

  it.each([
    [DeployTarget.Kubernetes, ZERO],
    [DeployTarget.CloudRun, { ...ZERO, ...QUICK, scaleToZero: true }],
    [DeployTarget.Ecs, ZERO],
  ])("a worker generated at zero on %s has nothing that reads the store", (target, facts) => {
    const request = { ...REQUEST, target, minReplicas: 0 };
    const { files } = generateDeployment(facts, request);
    const { units } = readDeployment(manifestsOf(files));

    const problems = checkDeployment(units, facts);
    expect(problems.map(({ code }) => code)).toEqual([
      "deploy.scale-to-zero-missing-store-trigger",
    ]);
    // KEDA is Kubernetes' alone
    expect(problems[0]?.message.includes("KEDA")).toBe(target === DeployTarget.Kubernetes);
  });
});

describe("#1617 AC2: [deploy.keda-threshold-mismatch]", () => {
  const at = (trigger: string) => check(scaled(trigger, "minReplicaCount: 1"));

  it.each([
    ["a gauge", PROMETHEUS],
    ["PostgreSQL", POSTGRES],
    ["MySQL", '{ type: mysql, metadata: { queryValue: "4" } }'],
    ["MongoDB", '{ type: mongodb, metadata: { queryValue: "4.0" } }'],
  ])("the threshold of %s is the steps one instance runs, or a warning", (_name, trigger) => {
    expect(at(trigger).found).toEqual([]);
    const { found, problems } = at(trigger.replace(/"4(?:\.0)?"/, '"8"'));
    expect(found).toEqual([MISMATCH]);
    expect(problems[0]?.message).toContain("8");
    expect(problems[0]?.message).toContain("maxConcurrentSteps 4");
  });

  it("parses multi-digit fractional thresholds, ignores non-database trigger queries, and handles missing wake query metadata", () => {
    const frac = check(
      scaled('{ type: mongodb, metadata: { queryValue: "4.25" } }', "minReplicaCount: 1"),
    );
    expect(frac.found).toEqual([MISMATCH]);
    expect(frac.problems[0]?.message).toContain("per 4.25;");

    const files = manifestsOf(generateDeployment(FACTS, REQUEST).files);
    const promRead = readDeployment([
      ...files,
      {
        path: "scaled.yaml",
        text: scaled('{ type: prometheus, metadata: { threshold: "4", query: q } }'),
      },
    ]);
    const worker = promRead.units.find((unit) => unit.name === "orders-app-worker");
    expect(worker?.triggers?.[0]?.asks).toBeUndefined();

    const noQueryFacts: DeployFacts = {
      ...ZERO,
      wakeQuery: { scaler: "postgresql", query: "  SELECT 1  " },
    };
    expect(
      check(scaled('{ type: postgresql, metadata: { targetQueryValue: "4" } }'), noQueryFacts)
        .found,
    ).toEqual([UNPROVEN]);
    expect(
      check(
        scaled('{ type: postgresql, metadata: { targetQueryValue: "4", query: "SELECT 1" } }'),
        noQueryFacts,
      ).found,
    ).toEqual([]);

    const mongoFacts: DeployFacts = {
      ...ZERO,
      backend: "mongodb",
      wakeQuery: { scaler: "mongodb", query: "{}", collection: "wake", database: "app" },
    };
    expect(
      check(
        scaled(
          '{ type: mongodb, metadata: { queryValue: "4", query: "{}", collection: wake, dbName: other } }',
        ),
        mongoFacts,
      ).found,
    ).toEqual([UNPROVEN]);

    // unit with triggers: undefined must not fail in wakeProblem or thresholdProblems
    if (worker === undefined) throw new Error("expected worker");
    const untriggered = { ...worker, minReplicas: 0, triggers: undefined };
    expect(checkDeployment([untriggered], ZERO).map(({ code }) => code)).toEqual([
      "deploy.scale-to-zero-missing-store-trigger",
    ]);
  });

  it("each trigger that differs is said, and one that names none", () => {
    const eight = POSTGRES.replace('"4"', '"8"');
    expect(at(`${eight}, ${PROMETHEUS.replace('"4"', '"2"')}`).found).toEqual([MISMATCH, MISMATCH]);
    expect(at("{ type: prometheus, metadata: { query: q } }").found).toEqual([MISMATCH]);
  });

  it("a trigger that measures something else has no such threshold", () => {
    expect(at('{ type: cpu, metadata: { value: "60" } }').found).toEqual([]);
  });

  it("is asked of the workloads that run steps alone, and only when the application caps them", () => {
    const eight = PROMETHEUS.replace('"4"', '"8"');
    expect(check(scaled(eight, "minReplicaCount: 1", "orders-app-ingress")).found).toEqual([]);
    const uncapped = { ...ZERO, maxConcurrentSteps: undefined };
    expect(check(scaled(eight, "minReplicaCount: 1"), uncapped).found).toEqual([]);
  });

  it("a threshold that is no number, a trigger with no type and triggers that are no list are errors", () => {
    expect(at(PROMETHEUS.replace('"4"', '"many"')).found).toEqual([UNREADABLE]);
    // metadata holds texts alone: KEDA's own schema refuses a bare number
    expect(at(PROMETHEUS.replace('"4"', "4")).found).toEqual([UNREADABLE]);
    expect(at("{ metadata: {} }").found).toEqual([UNREADABLE]);
    expect(check(scaled("").replace("[]", "none")).found).toContain(UNREADABLE);
  });
});
