/** #1665: what the monitor reads of an instance — the holds of a variant, its live workers, its hours — and the profiles roots go to. */
import { describe, expect, it, vi } from "vitest";
import type { OwnBuild } from "../../src/app/own-build.js";
import { openProfilesOf } from "../../src/application/experiment-profiles.js";
import { experimentReadersOf } from "../../src/application/experiment-readers.js";
import type { ExperimentRecord } from "../../src/experiments/record.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { Ttl, Workflow } from "../../src/index.js";
import { days } from "../../src/units/index.js";
import { onStart } from "../helpers/flow.js";
import { asFixture } from "../helpers/as-fixture.js";
import { Finish, Start, workflowWith } from "../core/observers/fixture.js";

/** A workflow whose holds for a missing build wait for a person. */
@Workflow({
  name: "strict-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000, temperature: 0, cache: true } },
  flow: [onStart(Start).toFinish(Finish)],
  holdPolicy: { [HoldReason.NoCompatibleBuild]: { autoLift: false } },
})
class StrictWorkflow {}

const LENIENT = "lenient-workflow";

type Assembled = Parameters<typeof experimentReadersOf>[1]["assembled"];

const readersOf = (
  infrastructure: object,
  ownBuild?: object,
  assembled: object = { application: Object, workflows: [] },
) =>
  experimentReadersOf(asFixture<Infrastructure>(infrastructure), {
    ...{ reflection: undefined, now: () => new Date(0) },
    assembled: asFixture<Assembled>(assembled),
    ownBuild: asFixture<OwnBuild | undefined>(ownBuild),
  });

describe("the holds that count against a variant", () => {
  const held = (rootExecutionId: string) => ({
    tenantId: "acme",
    rootExecutionId,
    hold: { reason: HoldReason.NoCompatibleBuild, heldAt: 0, liftAt: null, holdEpoch: 1 },
  });
  const pins: Readonly<Record<string, object | undefined>> = {
    first: { experimentId: "e", variantId: "v" },
    second: { experimentId: "e", variantId: "v" },
    control: undefined,
    armless: { experimentId: "e" },
    strange: { variantId: "v" },
  };

  /** How many holds of `e/v` count for an experiment of `workflow`, read in two pages. */
  async function countOf(workflow: string, workflows: readonly object[]) {
    const listFrameworkHolds = vi.fn(({ after }: { readonly after?: string }) =>
      Promise.resolve(
        after === undefined
          ? { items: ["first", "control", "armless"].map(held), next: "page-2" }
          : { items: ["strange", "second"].map(held) },
      ),
    );
    const infrastructure = {
      executionLeases: { listFrameworkHolds },
      executionTrees: {
        findByIdInTree: (tree: { readonly rootExecutionId: string }) =>
          Promise.resolve(pins[tree.rootExecutionId]),
      },
      rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
    };
    const readers = readersOf(infrastructure, undefined, { application: Object, workflows });
    const count = await readers.readHolds();
    expect(listFrameworkHolds.mock.calls).toEqual([
      [{ limit: 200, after: undefined }],
      [{ limit: 200, after: "page-2" }],
    ]);
    return count(asFixture<ExperimentRecord>({ experimentId: "e", workflow }), "v");
  }

  const strict = { config: { name: "strict-workflow" }, graph: { type: StrictWorkflow } };
  const lenient = { config: { name: LENIENT }, graph: { type: workflowWith(LENIENT) } };

  it("are read page by page, by the hold policy of the experiment's own workflow", async () => {
    // the framework lifts such a hold by itself, unless the workflow says that a person does
    expect(await countOf("strict-workflow", [lenient, strict])).toBe(2);
    expect(await countOf(LENIENT, [strict, lenient])).toBe(0);
  });

  it("are read with the defaults for a workflow this instance does not run", async () => {
    expect(await countOf("unknown-workflow", [strict])).toBe(0);
  });
});

describe("whether a build has a live worker", () => {
  const VARIANT = { experimentId: "e", variantId: "v" };
  const queuedOf = (...queued: readonly object[]) => ({
    rootQueue: { queuedOfVariants: () => Promise.resolve(queued) },
  });
  const own = (scaleToZero: boolean, ...live: readonly string[]) => ({
    ref: { buildId: "b-1" },
    application: "app",
    aliveSince: () => 0,
    deployment: { scaleToZero },
    records: { liveBuilds: () => Promise.resolve(live.map((buildId) => ({ buildId }))) },
  });
  const isAlive = (ownBuild: object | undefined, infrastructure: object = queuedOf(VARIANT)) =>
    readersOf(infrastructure, ownBuild).hasLiveWorker("b-2", asFixture<never>(VARIANT));

  it("is taken for granted by an instance that registered none", async () => {
    expect(await isAlive(undefined)).toBe(true);
    expect(await isAlive({ ...own(false), ref: undefined })).toBe(true);
  });

  it("is what the store knows of its workers", async () => {
    expect(await isAlive(own(false, "b-1", "b-2"))).toBe(true);
    expect(await isAlive(own(false, "b-1"))).toBe(false);
    expect(await isAlive(own(false))).toBe(false);
    // of one that does not scale to zero it is not asked who waits
    expect(await isAlive(own(false, "b-1"), queuedOf())).toBe(false);
    expect(await isAlive(own(true, "b-1", "b-2"))).toBe(true);
  });

  it("is asked of a deployment that scales to zero only while the variant's roots wait", async () => {
    const zero = own(true, "b-1");
    expect(await isAlive(zero, queuedOf())).toBe(true);
    expect(await isAlive(zero, queuedOf(VARIANT))).toBe(false);
    expect(await isAlive(zero, queuedOf({ experimentId: "e", variantId: "w" }, VARIANT))).toBe(
      false,
    );
    const others = [
      { experimentId: "e", variantId: "w" },
      { experimentId: "f", variantId: "v" },
    ];
    expect(await isAlive(zero, queuedOf(...others))).toBe(true);
  });
});

describe("the hours of an application without rollups", () => {
  it("are none", async () => {
    expect(await readersOf({}).readHours(asFixture<never>({}), asFixture<never>({}))).toEqual([]);
  });
});

describe("the profiles roots may be sent to", () => {
  const recordOf = (id: number, ...variants: readonly object[]) =>
    asFixture<ExperimentRecord>({ experimentId: `e-${String(id)}`, variants });
  const plain = (count: number, from = 0) =>
    Array.from({ length: count }, (_, index) => recordOf(from + index));

  it("are those of the variants that serve", async () => {
    const list = vi.fn(() =>
      Promise.resolve([
        recordOf(
          1,
          { profile: "open", status: "active" },
          { profile: "won", status: "promoted" },
          { profile: "gone", status: "aborted-by-guardrail" },
          { status: "active" },
        ),
        asFixture<ExperimentRecord>({
          endedAt: new Date(0),
          variants: [{ profile: "closed", status: "promoted" }],
        }),
      ]),
    );
    expect([...(await openProfilesOf({ list }))]).toEqual(["open", "won"]);
    expect(list.mock.calls).toEqual([
      [{ statuses: ["active", "promoted"], limit: 200, after: undefined }],
    ]);
  });

  it("are read to the last page, each after the last experiment of the one before", async () => {
    const first = plain(200);
    const pages = [first, [recordOf(201, { profile: "late", status: "active" })]];
    const list = vi.fn((_query: object) => Promise.resolve(pages.shift() ?? []));
    expect([...(await openProfilesOf({ list }))]).toEqual(["late"]);
    expect(list.mock.calls.map(([query]) => (query as { after?: unknown }).after)).toEqual([
      undefined,
      first[199],
    ]);
  });
});
