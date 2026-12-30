/** #1665 (ADR-0048): the set of a candidate profile runs on the stores of its instance, and an instance's experiments run on its sets. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltApp } from "../../src/app/create-app.js";
import { LentBuild } from "../../src/app/lent-build.js";
import type { OwnBuild } from "../../src/app/own-build.js";
import type { AssembledApplication } from "../../src/application/assemble.js";
import {
  candidateApplicationOf,
  candidateOf,
  type CandidateHost,
} from "../../src/application/candidate-application.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import { checkCertificates } from "../../src/application/instance-certificates.js";
import {
  instanceExperimentsOf,
  type ExperimentHost,
} from "../../src/application/instance-experiments.js";
import { instancePartsOf } from "../../src/application/instance-steps.js";
import type { ApplicationStoppingError } from "../../src/core/errors.js";
import { env } from "../../src/environments/index.js";
import type { RoutedSubject } from "../../src/experiments/experiment-router.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import type { StoreClock } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import { defineStorageDriver, StorageRole } from "../../src/storage/storage-driver.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { asFixture } from "../helpers/as-fixture.js";

vi.mock("../../src/application/instance-certificates.js", () => ({
  checkCertificates: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../src/application/instance-steps.js", () => ({
  instancePartsOf: vi.fn(() => Promise.resolve({ stepEntries: "its own", stepSlots: "none" })),
}));

const certificates = vi.mocked(checkCertificates);
const partsMade = vi.mocked(instancePartsOf);

beforeEach(() => {
  certificates.mockClear();
  partsMade.mockClear();
});

const driverAt = (path: unknown) =>
  defineStorageDriver({
    ...{ role: StorageRole.Database, backend: "stub", describes: "a stub", providers: [] },
    settings: { kind: "stub", path },
  });

class OwnLedger extends InMemoryCostLedgerRepository {}

const workflow = (name: string) => ({ config: { name } });

/** An application whose profile `fast` assembles to `candidate` over what it is itself. */
function assembledOf(candidate?: object, more: object = {}): AssembledApplication {
  const own = { name: "shop", providers: [], workflows: [workflow("orders")], ...more };
  return asFixture<AssembledApplication>({
    ...own,
    ...(candidate === undefined
      ? {}
      : { withCandidateProfile: () => Promise.resolve({ ...own, ...candidate }) }),
  });
}

const candidateWith = (assembled: AssembledApplication, host: object = {}) =>
  candidateOf(asFixture<CandidateHost>({ assembled, options: {}, seams: {}, ...host }), "fast");

const MOVED =
  "it changes the storage or a store of shop: a variant runs on the stores of the instance";

describe("the application under a candidate profile", () => {
  it("is refused when it cannot be assembled again", async () => {
    const refused = {
      message: expect.stringContaining("shop cannot be assembled again") as unknown,
    };
    await expect(candidateWith(assembledOf())).rejects.toMatchObject(refused);
    const none = asFixture<AssembledApplication>({
      ...assembledOf(),
      withCandidateProfile: () => Promise.resolve(undefined),
    });
    await expect(candidateWith(none)).rejects.toMatchObject(refused);
  });

  it("is refused when it keeps a store in another class, or its storage elsewhere", async () => {
    await expect(candidateWith(assembledOf({ providers: [OwnLedger] }))).rejects.toThrow(MOVED);
    const storageAt = (path: unknown) => ({
      storage: { database: { cls: Object, meta: { driver: driverAt(path) } } },
    });
    const moved = assembledOf(storageAt("/other.db"), storageAt("/shop.db"));
    await expect(candidateWith(moved)).rejects.toThrow(MOVED);
    // the same place by another name: a reference is read from the environment the instance was given
    const named = assembledOf(storageAt(env("SHOP_DB")), storageAt("/shop.db"));
    const options = { processEnv: { SHOP_DB: "/shop.db" } };
    await expect(candidateWith(named, { options })).resolves.toMatchObject({ name: "shop" });
  });

  it("has the workflows the instance runs, and no other", async () => {
    const both = assembledOf({ workflows: [workflow("others"), workflow("orders")] });
    expect((await candidateWith(both)).workflows).toEqual([workflow("orders")]);
  });

  it("has its certificates checked where the instance's are", async () => {
    const assembled = assembledOf({});
    await candidateWith(assembled);
    await candidateWith(assembled, { seams: { checksCertificates: false } });
    expect(certificates).not.toHaveBeenCalled();
    const options = { processEnv: {} };
    await candidateWith(assembled, { options, seams: { checksCertificates: true } });
    expect(certificates).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "shop" }),
      options,
    );
  });
});

/** The base of an instance, with a hub that answers each call by its name. */
function baseOf(more: object = {}) {
  const calls: unknown[] = [];
  const answer =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
      return name;
    };
  const names = ["noticesFor", "recipientsOf", "recipients", "delivered", "look", "settled"];
  const bound = ["tallyTo", "bind", "interruptedBy"];
  const notices = Object.fromEntries([...names, ...bound].map((name) => [name, answer(name)]));
  const base = {
    resolved: { logger: {} },
    maskedLogger: "masked",
    pii: { infrastructure: { clock: "clock" }, log: "log", logs: "logs", mask: { of: "mask" } },
    instance: { remoteChildren: { instanceId: "i-1" }, stepSlots: "slots", notices },
    own: { ownBuild: undefined },
    observed: "observed",
    ...more,
  };
  return { base, calls };
}

describe("the workflow set of a candidate profile", () => {
  const built = asFixture<BuiltApplication>({});
  const setOf = async (base: object) => {
    const build = vi.fn((..._call: unknown[]) => Promise.resolve(built));
    const host = { assembled: assembledOf({}), options: { canary: true }, seams: {}, base };
    expect(await candidateApplicationOf(asFixture<CandidateHost>(host), "fast", build)).toBe(built);
    const [candidate, options, seams] = build.mock.calls[0] ?? [];
    return {
      candidate,
      options,
      seams: asFixture<{ host: CandidateHost["base"] }>(seams as object),
    };
  };

  it("runs in the instance's process and is no canary, on its stores and its build", async () => {
    const ownBuild = asFixture<OwnBuild>({ sources: { deployment: {} }, ref: "its ref" });
    const { base } = baseOf({ bounds: { outages: "outages" }, own: { ownBuild } });
    const { options, seams } = await setOf(base);
    expect(options).toEqual({ role: "api", canary: false });
    expect(seams).toMatchObject({ clock: "clock", instanceId: "i-1" });
    expect(partsMade).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "shop" }),
      "clock",
      "log",
      { clock: "clock", outages: "outages" },
      { application: { instanceId: "i-1" } },
    );
    const { own, instance, observed, pii } = seams.host;
    expect(own.ownBuild).toBeInstanceOf(LentBuild);
    expect(own.ownBuild?.ref).toBe("its ref");
    expect(instance).toMatchObject({ stepEntries: "its own", stepSlots: "slots" });
    expect(observed).toBe("observed");
    expect(() => {
      pii.mask.withWorkflow(undefined, asFixture<never>({}));
    }).not.toThrow();
  });

  it("has no build where the instance has none", async () => {
    const { seams } = await setOf(baseOf().base);
    expect(seams.host.own.ownBuild).toBeUndefined();
    expect(partsMade.mock.calls[0]?.[3]).toHaveProperty("outages", undefined);
  });

  it("tells the instance's notices of its pauses, and of nothing the instance is bound by", async () => {
    const { base, calls } = baseOf();
    const { notices } = (await setOf(base)).seams.host.instance;
    const given = asFixture<never>({ of: "the call" });
    expect(notices.noticesFor(given)).toBe("noticesFor");
    expect(notices.recipientsOf(given)).toBe("recipientsOf");
    expect(notices.recipients()).toBe("recipients");
    notices.delivered();
    expect(notices.look()).toBe("look");
    expect(notices.settled()).toBe("settled");
    notices.tallyTo(given);
    notices.bind(given);
    notices.interruptedBy(given);
    expect(calls).toEqual([
      ["noticesFor", given],
      ["recipientsOf", given],
      ...["recipients", "delivered", "look", "settled"].map((name) => [name]),
    ]);
  });
});

describe("the experiments of an instance", () => {
  const SUBJECT = asFixture<RoutedSubject>({
    ...{ tenantId: "acme", workflow: "orders", threadId: "t", executionId: "root-1" },
  });
  const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

  function rig(more: { readonly infrastructure?: object; readonly host?: object } = {}) {
    const clock = new VirtualClock();
    const warn = vi.fn();
    const release = vi.fn(() => Promise.resolve(0));
    const infrastructure = {
      clock,
      experiments: new InMemoryExperimentRepository(new InMemoryDatabase()),
      rootQueue: {
        releasePinnedBuildForExperiment: release,
        findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
      },
      executionTrees: { findByIdInTree: () => Promise.resolve({ targetProfile: "fast" }) },
      rateLimits: { addToWindow: () => Promise.resolve(1), release: () => Promise.resolve() },
      executionLeases: {},
      ...more.infrastructure,
    };
    const { base } = baseOf();
    const host = {
      assembled: assembledOf({}),
      options: { canary: false },
      seams: {},
      build: () => Promise.reject(new Error("no such model")),
      ...more.host,
      base: { ...base, pii: { ...base.pii, infrastructure, log: { warn } }, observed: {} },
    };
    return { experiments: instanceExperimentsOf(asFixture<ExperimentHost>(host)), warn, release };
  }

  it("send a root nowhere while there is none, and say so when they cannot be read", async () => {
    const none = rig();
    expect(await none.experiments.targetOf(SUBJECT)).toEqual({});
    expect(none.warn).not.toHaveBeenCalled();

    const list = () => Promise.reject(new Error("the store is down"));
    const down = rig({ infrastructure: { experiments: { list } } });
    expect(await down.experiments.targetOf(SUBJECT)).toEqual({});
    expect(down.warn.mock.calls).toEqual([
      [
        "experiment.not-routed",
        "the experiments of orders could not be read, the root runs on control: the store is down",
        { executionId: "root-1", tenantId: "acme" },
      ],
    ]);
    expect(await down.experiments.pinnedProfiles()).toEqual([]);
  });

  it("send a root to its variant, name the variant's profile, and release what waits when it is aborted", async () => {
    const { experiments, release } = rig();
    const { experimentId } = await experiments.service.create(
      asFixture<CreateExperimentInput>({
        ...{
          name: "models",
          workflow: "orders",
          tenantScope: "*",
          mode: ExperimentMode.ProfileSplit,
        },
        control: { profile: "base" },
        variants: [{ variantId: "v", profile: "fast", weightBps: 10_000 }],
      }),
    );
    expect(await experiments.targetOf(SUBJECT)).toEqual({
      ...{ experimentId, variantId: "v", targetProfile: "fast", targetBuildId: undefined },
    });
    expect(await experiments.pinnedProfiles()).toEqual(["fast"]);
    release.mockRejectedValueOnce(new Error("the queue is down"));
    // an abort whose roots were not released is not told as done
    await expect(experiments.commands.abort(experimentId)).rejects.toThrow("the queue is down");
    expect(release).toHaveBeenCalledExactlyOnceWith(experimentId, undefined);
  });

  it("refuse and interrupt the runs of every set with the instance's own", async () => {
    const calls: unknown[] = [];
    const moves = {
      refuse: (deadline: AbortSignal) => calls.push(["refuse", deadline]),
      interrupt: (reason: unknown) => calls.push(["interrupt", reason]),
    };
    const close = () => Promise.resolve(calls.push("closed"));
    const build = () => Promise.resolve({ workflows: [moves, moves], app: { close } });
    const { experiments } = rig({ host: { build } });
    expect(await experiments.canMove(TREE)).toBe(true);

    const reason = asFixture<ApplicationStoppingError>({ code: "app.stopping" });
    experiments.interrupt(reason);
    await vi.waitFor(() => {
      expect(calls).toEqual([
        ["interrupt", reason],
        ["interrupt", reason],
      ]);
    });
    calls.length = 0;
    const { signal } = new AbortController();
    await experiments.close(signal);
    expect(calls.filter((call) => call !== "closed")).toEqual([
      ["refuse", signal],
      ["refuse", signal],
    ]);
    expect(calls).toContain("closed");
  });

  it("say why a set was not closed", async () => {
    const close = () => Promise.reject(new Error("a server hangs"));
    const build = () => Promise.resolve({ workflows: [], app: { close } });
    const { experiments, warn } = rig({ host: { build } });
    await experiments.canMove(TREE);
    await experiments.close(new AbortController().signal);
    expect(warn.mock.calls).toEqual([
      ["experiment.profile-set", 'the set of the profile "fast" was not closed: a server hangs'],
    ]);
  });

  it("tell with the instance's beat which profiles it cannot run", async () => {
    const ownBuild = { unavailableProfiles: () => ["unset"] };
    const base = { ...baseOf().base, own: { ownBuild } };
    const infrastructure = {
      clock: new VirtualClock(),
      executionTrees: { findByIdInTree: () => Promise.resolve({ targetProfile: "fast" }) },
      experiments: {},
    };
    const experiments = instanceExperimentsOf(
      asFixture<ExperimentHost>({
        ...{ assembled: assembledOf({}), options: { canary: false }, seams: {} },
        build: () => Promise.reject(new Error("no such model")),
        base: { ...base, observed: {}, pii: { infrastructure, log: { warn: vi.fn() } } },
      }),
    );
    expect(ownBuild.unavailableProfiles()).toEqual([]);
    expect(await experiments.canMove(TREE)).toBe(false);
    expect(ownBuild.unavailableProfiles()).toEqual(["fast"]);
  });

  it("run a shadow of control on the instance's own app, once it is built", async () => {
    const slot = { key: "k", slotId: "1", holderInstanceId: "i", expiresAt: new Date(9) };
    const payload = JSON.stringify({
      ...{ input: {}, contexts: { tenant: { id: "acme" } } },
      shadow: { slot, sourceExecutionId: "live-1" },
    });
    const row = asFixture<Parameters<BuiltApp["runQueued"]>[0]>({
      ...{ ...SUBJECT, payload, start: "begin", isShadowDryRun: true },
      ...{ experimentId: "e", variantId: "v" },
    });
    const context = applicationContextOf({
      ...{ name: "test-application", version: "1.0.0" },
      ...{ instanceId: "i", startedAt: new Date(0) },
    });
    const leases = new InMemoryExecutionLeaseRepository(
      asFixture<StoreClock>(new VirtualClock()),
      context,
      new InMemoryDatabase(),
    );
    const find = () =>
      Promise.resolve({ experimentId: "e", variants: [{ variantId: "v", status: "active" }] });
    const { experiments, warn } = rig({
      infrastructure: {
        experiments: { find },
        rateLimits: { renew: () => Promise.resolve(true), release: () => Promise.resolve() },
        executionLeases: leases,
      },
    });
    const nodes = new Map([["begin", { kind: ComponentKind.WorkflowStart, component: Object }]]);
    const one = asFixture<BuiltApp>({ deps: { steering: {}, graph: { nodes } } });
    const [routed] = experiments.routed([one]);
    expect(await routed?.runQueued(row)).toEqual({ kind: "ended", status: "failed" });
    expect(warn.mock.calls[0]?.[1]).toContain("the instance is not built yet");

    const execute = vi.fn(() => Promise.resolve("done"));
    experiments.bind(asFixture<BuiltApplication>({ app: { execute } }));
    expect(await routed?.runQueued(row)).toEqual({ kind: "ended", status: "answered" });
    expect(execute).toHaveBeenCalledOnce();
  });
});
