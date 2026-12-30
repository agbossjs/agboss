/** #1609: what an experiment's input and changes are refused for, in the words an operator reads, and the changes at their edges. */
import { describe, expect, it, vi } from "vitest";
import { creationWarningsOf, type CreationFacts } from "../../src/experiments/creation-warnings.js";
import { parsedChange, parsedInput, parsedQuery } from "../../src/experiments/create-schema.js";
import {
  ExperimentConflictError,
  ExperimentInvalidError,
  ExperimentInvalidWeightsError,
  ExperimentNotFoundError,
  ExperimentStateError,
  ExperimentTooManyVariantsError,
  ExperimentUnmonitoredError,
} from "../../src/experiments/errors.js";
import {
  assertRunning,
  closedRecord,
  promotedRecord,
  reweightedRecord,
  steppedRecord,
  variantOf,
} from "../../src/experiments/experiment-changes.js";
import {
  checkedInput,
  checkedMirrorRates,
  checkedSteps,
  checkedUnmonitored,
} from "../../src/experiments/experiment-input.js";
import {
  ExperimentService,
  type ExperimentServiceDeps,
} from "../../src/experiments/experiment-service.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "../../src/experiments/record.js";
import { allocated, weightsOfRing } from "../../src/experiments/slot-ring.js";
import {
  ExperimentMode,
  PromotionMode,
  type CreateExperimentInput,
  type ExperimentVariantSpec,
} from "../../src/experiments/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";

const NOW = new Date("2026-01-05T09:00:00.000Z");
const { BuildSplit, ProfileSplit, ShadowMirror } = ExperimentMode;

const spec = (
  variantId: string,
  weightBps = 100,
  over: Partial<ExperimentVariantSpec> = {},
): ExperimentVariantSpec => ({ variantId, profile: "economy", weightBps, ...over });
const inputOf = (over: Partial<CreateExperimentInput> = {}): CreateExperimentInput => ({
  ...{ name: "models", workflow: "support", tenantScope: "acme", mode: ProfileSplit },
  ...{ control: { profile: "base" }, variants: [spec("a")] },
  ...over,
});
const recordOf = (
  variants: readonly (ExperimentVariantSpec & Partial<ExperimentVariantRecord>)[],
  over: Partial<ExperimentRecord> = {},
): ExperimentRecord => ({
  ...inputOf(),
  ...{ experimentId: "e-1", stickyBy: "thread", salt: "salt-1", status: "active", version: 1 },
  variants: variants.map((one) => ({ status: "active", ...one })),
  slotMap: allocated(
    "salt-1",
    over.mode === ShadowMirror
      ? {}
      : Object.fromEntries(variants.map((one) => [one.variantId, one.weightBps])),
  ),
  ...{ createdAt: NOW, updatedAt: NOW },
  ...over,
});
const refused = (Refusal: new (options: { message: string }) => Error, message: string) =>
  new Refusal({ message });

describe("the input of an experiment", () => {
  const invalid = (message: string) =>
    refused(ExperimentInvalidError, `[experiment.invalid] ${message}`);
  const checking = (over: Partial<CreateExperimentInput>) => () => {
    checkedInput(inputOf(over));
  };

  it("names its name, its workflow and its tenants, blanks being no name", () => {
    const names = invalid("an experiment names its name, workflow and tenantScope");
    for (const field of ["name", "workflow", "tenantScope"])
      for (const blank of ["", "  "])
        expect(checking({ [field]: blank }), `${field} "${blank}"`).toThrow(names);
    expect(checking({ variants: [] })).toThrow(invalid("an experiment has at least one variant"));
  });

  it("names what control and each variant run: a profile, a build, or of a shadow either", () => {
    const build = { profile: undefined, buildId: "b-1" };
    const bare = [spec("a", 100, { profile: undefined })];

    expect(checking({ control: { buildId: "b-1" } })).toThrow(invalid("control names no profile"));
    expect(checking({ mode: BuildSplit, variants: [spec("a", 100, build)] })).toThrow(
      invalid("control names no buildId"),
    );
    expect(checking({ variants: [spec("a", 100, build)] })).toThrow(
      invalid('variant "a" names no profile'),
    );
    expect(checking({ mode: BuildSplit, control: { buildId: "b-0" } })).toThrow(
      invalid('variant "a" names no buildId'),
    );
    expect(checking({ mode: ShadowMirror, control: {}, variants: bare })).toThrow(
      invalid('variant "a" names no profile or buildId'),
    );
    for (const variants of [[spec("a")], [spec("a", 100, build)]])
      expect(checking({ mode: ShadowMirror, control: {}, variants })).not.toThrow();
  });

  it("names each variant once, and none by a blank or by control's name", () => {
    const taken = (id: string) => invalid(`variant id "${id}" is empty, reserved or already used`);

    expect(checking({ variants: [spec("a"), spec("a")] })).toThrow(taken("a"));
    for (const id of ["", "  ", "control"])
      expect(checking({ variants: [spec(id)] })).toThrow(taken(id));
  });

  it("has eight variants at most: said before anything else of them", () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, at) => spec(`v${String(at)}`, 10));

    expect(checking({ variants: many(8) })).not.toThrow();
    expect(checking({ control: {}, variants: many(9) })).toThrow(
      refused(
        ExperimentTooManyVariantsError,
        "[experiment.too-many-variants] an experiment has at most 8 variants, got 9",
      ),
    );
  });

  it("mirrors into each of eight shadows at a rate of its own", () => {
    const rates = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, at) => [`v${String(at)}`, 10_000]));

    expect(() => {
      checkedMirrorRates(rates(8));
    }).not.toThrow();
    expect(() => {
      checkedMirrorRates(rates(9));
    }).toThrow(ExperimentTooManyVariantsError);
  });

  it("leaves control a slot at the last steps", () => {
    const stepping = (last: number) => () => {
      checkedSteps([spec("a", 100, { stepsBps: [last] })]);
    };

    expect(stepping(9_990)).not.toThrow();
    expect(stepping(10_000)).toThrow(ExperimentInvalidWeightsError);
  });

  it("asks nothing of a monitor by a guardrail that is left out, and is told who is missing", () => {
    const asked = (monitor: boolean, runs: boolean, guardrails: object) => () => {
      checkedUnmonitored(
        { ...inputOf(), guardrails, promotionMode: PromotionMode.AutoProgressive },
        { monitor, runs },
      );
    };
    const unwatched = (why: string, what: string) =>
      refused(
        ExperimentUnmonitoredError,
        `[experiment.not-monitored] ${why}, and nothing would act on ${what}: leave it out and end the experiment by hand`,
      );

    expect(asked(false, true, { maxHoldCount: 1, maxErrorRateDelta: undefined })).toThrow(
      unwatched(
        "no instance runs the experiment monitor",
        "guardrails.maxHoldCount, promotionMode auto-progressive",
      ),
    );
    expect(asked(true, false, { maxHoldCount: 1 })).toThrow(
      unwatched(
        "the application records no reflection rollups (its `reflection` is disabled), so the experiment monitor cannot see how runs go",
        "promotionMode auto-progressive",
      ),
    );
    expect(asked(true, true, { maxHoldCount: 1 })).not.toThrow();
  });
});

describe("the shape of what an experiment is created, changed and listed by", () => {
  it("refuses a control character, naming every field that is wrong", () => {
    expect(() => parsedInput(inputOf({ name: "a\u0000b", workflow: "a\n" }))).toThrow(
      refused(
        ExperimentInvalidError,
        "[experiment.invalid] name: must not contain control characters; workflow: must not contain control characters",
      ),
    );
    expect(() => parsedChange({ weights: { a: "1" } })).toThrow(
      refused(ExperimentInvalidError, "[experiment.invalid] weights.a: expected a number"),
    );
  });

  it("knows each objective of a promotion", () => {
    for (const objective of ["pareto", "quality", "cost", "latency"] as const)
      expect(parsedInput(inputOf({ criteria: { objective } })).criteria).toEqual({ objective });
    expect(() => parsedInput({ ...inputOf(), criteria: { objective: "" } })).toThrow(
      ExperimentInvalidError,
    );
  });

  it("knows each status, and keeps where a page goes on", () => {
    const query = {
      statuses: ["active", "promoted", "aborted", "completed"] as const,
      after: { createdAt: NOW, experimentId: "e-1" },
      limit: 1,
    };

    expect(parsedQuery(query)).toEqual(query);
    expect(() => parsedQuery({ statuses: [""], limit: 1 })).toThrow(ExperimentInvalidError);
  });
});

describe("what whoever creates an experiment is told", () => {
  it("that the runs of one owner, or of one tenant, are alike", () => {
    const facts: CreationFacts = {
      ...{ ungatedProviders: [], older: [], monitored: { monitor: true, runs: true } },
    };
    const told = (stickyBy: "owner" | "tenant" | "thread") =>
      creationWarningsOf(inputOf({ stickyBy }), facts).filter((one) => one.includes("alike"));

    expect(told("owner")).toEqual([
      "runs of one owner are alike: with few of them the verdict is surer than it should be",
    ]);
    expect(told("tenant")).toHaveLength(1);
    expect(told("thread")).toEqual([]);
  });
});

describe("a change of an experiment", () => {
  const state = (message: string) => refused(ExperimentStateError, `[experiment.state] ${message}`);

  it("is of a variant it has, and of one that is open", () => {
    const record = recordOf([spec("a"), { ...spec("b", 0), status: "aborted-by-guardrail" }]);

    expect(() => variantOf(record, "z")).toThrow(
      refused(ExperimentNotFoundError, "[experiment.not-found] no variant z"),
    );
    expect(() => reweightedRecord(record, { weights: { b: 10 } }, NOW)).toThrow(
      state("variant b is aborted-by-guardrail"),
    );
    expect(() => promotedRecord(record, "b", NOW)).toThrow(state("variant b cannot be promoted"));
  });

  it("is refused once the experiment does not run, whatever else is asked", () => {
    const record = recordOf([spec("a")], { status: "completed", endedAt: NOW });
    const over = state("experiment e-1 is completed");

    expect(() => {
      assertRunning(record);
    }).toThrow(over);
    expect(() => reweightedRecord(record, {}, NOW)).toThrow(over);
    // also from another weight than it has, which changes nothing of one that runs
    expect(() => steppedRecord(record, "a", NOW, 5)).toThrow(over);
    expect(() => promotedRecord(record, "a", NOW, 5)).toThrow(over);
  });

  it("adds a variant under a name of its own", () => {
    const record = recordOf([spec("a")]);
    const adding = (...addVariants: ExperimentVariantSpec[]) =>
      reweightedRecord(record, { addVariants }, NOW);

    expect(() => adding(spec("a"))).toThrow(ExperimentInvalidError);
    expect(() => adding(spec("b"), spec("b"))).toThrow(ExperimentInvalidError);
    expect(weightsOfRing(adding(spec("b", 200)).slotMap)).toEqual({ a: 100, b: 200 });
  });

  it("does not count the variants that are closed", () => {
    const open = Array.from({ length: 7 }, (_, at) => spec(`v${String(at)}`, 10));
    const record = recordOf([...open, { ...spec("old", 0), status: "aborted-by-operator" }]);

    expect(reweightedRecord(record, { addVariants: [spec("new", 10)] }, NOW).variants).toHaveLength(
      9,
    );
  });

  it("gives each shadow of a mirror a rate of its own, in whole slots", () => {
    const record = recordOf([spec("a", 6_000), spec("b", 6_000)], { mode: ShadowMirror });
    const to = (weightBps: number) => () =>
      reweightedRecord(record, { weights: { a: weightBps } }, NOW);

    expect(to(9_000)).not.toThrow();
    expect(to(15)).toThrow(ExperimentInvalidWeightsError);
  });

  it("counts the steps a variant still has to go, and not those it is past", () => {
    const record = recordOf([spec("a", 100, { stepsBps: [2_000, 6_000] }), spec("b", 1_000)]);
    const to = (weights: Record<string, number>) => () =>
      reweightedRecord(record, { weights }, NOW);

    // at 3 000 the step of 2 000 no longer rises from the weight, and is no plan any more
    expect(to({ a: 3_000 })).not.toThrow();
    expect(to({ b: 4_000 })).toThrow(ExperimentInvalidWeightsError);
  });

  it("closes what was promoted, once, and says what else to do", () => {
    const done = recordOf([spec("a", 0)], { status: "completed", endedAt: NOW });

    expect(closedRecord(done, NOW)).toBe(done);
    // a mirror is over with its promotion: there is nothing left to close
    const mirror = recordOf([{ ...spec("a", 0), status: "promoted" }], {
      ...{ mode: ShadowMirror, status: "promoted", endedAt: NOW },
    });
    expect(closedRecord(mirror, NOW)).toBe(mirror);
    expect(() => closedRecord(recordOf([spec("a")]), NOW)).toThrow(
      state(
        "experiment e-1 is active: only a promoted one is closed — promote a variant or abort it",
      ),
    );
  });
});

describe("the service", () => {
  function serviceOf(over: Partial<ExperimentServiceDeps> = {}) {
    const repository = new InMemoryExperimentRepository(new InMemoryDatabase());
    const service = new ExperimentService({
      ...{ repository, now: () => NOW, newId: () => "e-1" },
      release: () => Promise.resolve(0),
      ...over,
    });
    return { repository, service };
  }

  it("draws the ring by the salt it is given", async () => {
    const { service } = serviceOf({ newSalt: () => "salt-9" });

    const { salt, slotMap } = await service.create(inputOf());

    expect(salt).toBe("salt-9");
    expect(slotMap).toEqual(allocated("salt-9", { a: 100 }));
  });

  it("creates no second experiment of one id, and finds none that is not there", async () => {
    const { service } = serviceOf();
    await service.create(inputOf());

    await expect(service.create(inputOf())).rejects.toThrow(
      refused(ExperimentConflictError, "[experiment.conflict] the experiment id e-1 is taken"),
    );
    await expect(service.step("e-2", "a")).rejects.toThrow(
      refused(ExperimentNotFoundError, "[experiment.not-found] no experiment e-2"),
    );
  });

  it("writes as often as it may, and then says that nothing was written", async () => {
    const { repository, service } = serviceOf({ maxAttempts: 2 });
    const current = await service.create(inputOf());
    const replace = vi.spyOn(repository, "replace").mockResolvedValue({ replaced: false, current });

    await expect(service.reweight("e-1", { weights: { a: 200 } })).rejects.toThrow(
      refused(
        ExperimentConflictError,
        "[experiment.conflict] experiment e-1 kept changing: nothing was written",
      ),
    );
    expect(replace).toHaveBeenCalledTimes(2);
  });
});
