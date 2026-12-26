/**
 * #481 AC1, #526 AC2: the contract suites are published — `@agboss/core/testing/contracts`, an entry of its
 * own with its API report, not loaded by `@agboss/core/testing` — and each function registers the
 * contract's cases under the target's name, as many as the core ran before they were published.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import * as contracts from "../../../src/testing/contracts/index.js";
import { PING_CASE } from "../../../src/testing/contracts/define.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { runContractFixtures, type FixtureRun } from "./fixture-runs.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE = join(PACKAGE_ROOT, "src");

/** The published functions, by the suite title each registers. */
const SUITES: Readonly<Record<string, string>> = {
  a2aDirectMessageContract: "A2A direct message contract",
  fileContract: "A2A file contract",
  a2aTaskContract: "A2A task contract",
  checkpointSaverContract: "checkpoint saver contract",
  childExecutionQueueContract: "child execution queue contract",
  childWithdrawalContract: "child withdrawal contract",
  rootExecutionQueueContract: "root execution queue contract",
  costLedgerContract: "cost ledger contract",
  executionHistoryContract: "execution history contract",
  executionLeaseContract: "lease contract",
  executionAuditLogContract: "audit log contract",
  executionRecordContract: "execution record contract",
  executionRecordLeaseContract: "execution record lease contract",
  executionStreamContract: "execution stream contract",
  scheduleContract: "schedule contract",
  executionTreeContract: "execution tree contract",
  experimentContract: "experiment contract",
  fencedEffectContract: "fenced effect contract",
  meshRequestContract: "mesh request contract",
  outboundCallContract: "outbound call contract",
  pausedExecutionContract: "paused execution contract",
  rateLimitContract: "rate limit contract",
  reflectionRollupContract: "Reflection rollup contract",
};

/** The store-level cases each contract's suite ran per store before #481 (ping not counted). */
const CASES_BEFORE: Readonly<Record<string, number>> = {
  "checkpoint saver contract": 4,
  "child execution queue contract": 6,
  "cost ledger contract": 4,
  "execution history contract": 4,
  "lease contract": 9,
  "execution record contract": 4,
  "execution tree contract": 6,
  "mesh request contract": 4,
  "paused execution contract": 13,
  "rate limit contract": 8,
};

/** Every module of src/ that `entry` loads, statically or by `import()`. */
function modulesOf(entry: string): ReadonlySet<string> {
  const seen = new Set<string>();
  const pending = [entry];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
    for (const { fileName } of importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const target = resolve(dirname(file), fileName.replace(/\.js$/, ".ts"));
      if (existsSync(target)) pending.push(target);
    }
  }
  return seen;
}

const isContractModule = (file: string): boolean =>
  file.includes(join("src", "testing", "contracts"));

describe("#481 AC1: the published entry", () => {
  it("package.json exports @agboss/core/testing/contracts from the build, with its API report", () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
    const report = readFileSync(
      join(PACKAGE_ROOT, "api", "agboss-testing-contracts.api.md"),
      "utf8",
    );

    expect(pkg.exports["./testing/contracts"]).toEqual({
      types: "./dist/testing/contracts/index.d.ts",
      import: "./dist/testing/contracts/index.js",
    });
    for (const name of [
      ...Object.keys(SUITES),
      "ContractTarget",
      "StoreInstanceContext",
      "storeConformance",
      "StoreConformanceOptions",
      "StoreSet",
      "StoreConformanceError",
    ]) {
      expect(report).toContain(name);
    }
  });

  it("exports one function per contract, storeConformance and its error (#526), the RAG connector's (#700), effectKeyForTesting (#825), the capabilities and the virtual clock (#831), the channel transport's, its fixtures and its users (#1520, #1565), nothing else at run time", () => {
    const named = [...Object.keys(SUITES), "storeConformance", "StoreConformanceError"];
    // the cluster lease contract needs a cluster beside the database: the fixture store has none (#1321e)
    const kit = [
      "StoreCapability",
      "VirtualClock",
      "runConformanceSabotage",
      "executionLeaseClusterContract",
      "dataMapContract",
      "erasureContract",
      "sealedCheckpointSaverContract",
    ];
    expect(Object.keys(contracts).sort()).toEqual(
      [
        ...named,
        ...kit,
        "ragSourceContract",
        "endedTreeMetadataContract",
        // #1689: every store's tree-data probe and the GC of fence rows built on it
        "treeDataProbeContract",
        "threadPruningContract",
        "childQueueFairnessContract",
        "rootQueueFairnessContract",
        "tenantQueueStateErasureContract",
        "splitQueuesContract",
        "tenantCapContract",
        // #786: what of a store set needs a live worker, a contract of its own beside storeConformance
        "wakeDemandContract",
        "effectKeyForTesting",
        "channelTransportContract",
        "FakeTransportApp",
        "TRANSPORT_CHANNEL",
        "TRANSPORT_PAUSE",
        "TRANSPORT_TENANT",
        "TransportDelivery",
        "TransportUser",
      ].sort(),
    );
    const values = ["StoreCapability", "TransportUser", "TransportDelivery"];
    for (const [name, value] of Object.entries(contracts))
      if (!values.includes(name) && !name.startsWith("TRANSPORT_"))
        expect(value).toBeTypeOf("function");
    expect(contracts.TRANSPORT_PAUSE).toMatch(/^[0-9a-f]{32}$/);
    expect(contracts.TRANSPORT_TENANT).toBe("tenant-7");
    expect(contracts.VirtualClock).toBe(VirtualClock);
  });

  it("@agboss/core/testing does not pull it in: no module of the suites in its module graph", () => {
    const testing = modulesOf(join(SOURCE, "testing", "index.ts"));
    const published = modulesOf(join(SOURCE, "testing", "contracts", "index.ts"));

    expect(testing.size).toBeGreaterThan(50);
    expect([...testing].filter(isContractModule)).toEqual([]);
    // the check sees the suites where they are: from their own entry
    expect([...published].filter(isContractModule).length).toBeGreaterThan(10);
  });

  it("the root entry and /testing do not export a contract suite", async () => {
    const root = await import("../../../src/index.js");
    const testing = await import("../../../src/testing/index.js");

    for (const name of [
      ...Object.keys(SUITES),
      "sealedCheckpointSaverContract",
      "storeConformance",
      "StoreConformanceError",
    ]) {
      expect(name in root).toBe(false);
      expect(name in testing).toBe(false);
    }
  });
});

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures(["every-contract.contract-fixture.ts"]);
}, 120_000);

/** The cases run under `suite`. */
const casesUnder = (suite: string) => run.cases.filter((found) => found.suites[0] === suite);

describe("#481 AC1: each contract registers its cases under the target's name", () => {
  it("storeConformance registers each suite as `<contract> (<target name>)` and the store set's, every case passing", () => {
    const suites = new Set(run.cases.map((found) => found.suites[0]));

    expect(run.isFailed).toBe(false);
    expect(suites).toEqual(
      new Set([
        ...Object.values(SUITES).map((title) => `${title} (fixture-store)`),
        "store set (fixture-store)",
        // #533: the interleaving explorer's cases, over the set's fencing stores
        "interleavings (fixture-store)",
        // #1472: a set with no erasure target shows its gap as one skipped case, outside any suite
        undefined,
      ]),
    );
    // #799: but the in-memory queue's watch cases — it has no watchQueued — skipped, never passed
    expect(
      run.cases.filter((found) => found.state !== "pass").map((found) => [found.name, found.state]),
    ).toEqual([
      [
        "a child queued on another instance wakes the watch; it is claimed on the wake-up (#777)",
        "skip",
      ],
      ["two watches of one instance are woken alike, and each closes on its own (#777)", "skip"],
      ["erasure is not proven: no erasure target given", "skip"],
    ]);
  });

  it("#1616: the fair claim's cases are in no suite of storeConformance: a queue that takes no fairness passes its contract", () => {
    expect(run.cases.filter((found) => found.name.includes("#1616"))).toEqual([]);
  });

  it("every suite ends with the ping case", () => {
    for (const title of Object.values(SUITES)) {
      expect(casesUnder(`${title} (fixture-store)`).at(-1)?.name).toBe(PING_CASE);
    }
  });

  it("regression: no contract runs fewer cases per store than the core ran before #481", () => {
    for (const [title, before] of Object.entries(CASES_BEFORE)) {
      expect(casesUnder(`${title} (fixture-store)`).length, title).toBeGreaterThanOrEqual(
        before + 1,
      );
    }
  });

  it("case names are the core's: the lease contract's cases read as they did", () => {
    const lease = casesUnder("lease contract (fixture-store)");

    expect(lease.map((found) => [...found.suites.slice(1), found.name].join(" > "))).toEqual([
      "a tree's lease held by one instance is not given to the other",
      "past the lease the other takes it with token + 1, and the old holder's renew is false",
      "a released lease is taken at once with token + 1; another tenant's tree is its own",
      "acquire after expiry reports the previous holder; after release it does not",
      "a holder that takes its own expired lease back reports itself as the previous holder",
      "releasing a lost lease leaves the new holder's",
      "two takes of a free lease at once > #695: two instances take one never leased lease at once, round after round, in both orders: exactly one is given it, at the next epoch",
      "two takes of a free lease at once > #695: two instances take one released lease at once, round after round, in both orders: exactly one is given it, at the next epoch",
      "two takes of a free lease at once > #695: two instances take one expired lease at once, round after round, in both orders: exactly one is given it, at the next epoch",
      "a yielded lease > a yielded lease blocks another acquire until it expires",
      "a yielded lease > a renewal keeps a yielded lease past its first expiry, still yielded",
      "a yielded lease > the holder reclaims its yielded lease at token + 1: held again, the old epoch's renew false",
      "a yielded lease > a held lease is reclaimed too: the holder that never yielded moves to token + 1",
      "a yielded lease > an expired yielded lease is taken over with takenOverFrom; the old holder's reclaim, renew and yield then fail",
      "a yielded lease > a reclaim racing a takeover attempt: the holder wins while its lease is valid",
      "a yielded lease > a yielded lease its holder releases is free at once, with no previous holder",
      "a yielded lease > only the holder's own lease yields: another instance's, a released one and another tenant's tree do not",
      "a yielded lease > a yielded lease 1 ms before its expiry still blocks another acquire",
      "a yielded lease > an expired yielded lease, reclaimed and taken at once: exactly one instance holds it",
      "a yielded lease > a lease yielded twice is one yielded lease: both answer its time left, another acquire is refused",
      "a yielded lease > after a reclaim the old epoch is stale: its yield, reclaim and renew are refused",
      "a yielded lease > G7: a yield answers the time its lease has left on the store's clock — not extended: it still ends when its take said",
      "the lease's expiry, for its holder too > #534: renew of a held lease 1 ms before its expiry, not taken meanwhile, is kept",
      "the lease's expiry, for its holder too > #534: renew of a held lease exactly at its expiry, not taken meanwhile, is refused: the lease is over for its holder too",
      "the lease's expiry, for its holder too > #534: renew of a held lease 1 ms after its expiry, not taken meanwhile, is refused: the lease is over for its holder too",
      "the lease's expiry, for its holder too > #534: renew of a yielded lease 1 ms before its expiry, not taken meanwhile, is kept",
      "the lease's expiry, for its holder too > #534: renew of a yielded lease exactly at its expiry, not taken meanwhile, is refused: the lease is over for its holder too",
      "the lease's expiry, for its holder too > #534: renew of a yielded lease 1 ms after its expiry, not taken meanwhile, is refused: the lease is over for its holder too",
      "the lease's expiry, for its holder too > #534: reclaim of a yielded lease 1 ms before its expiry, not taken meanwhile, is kept",
      "the lease's expiry, for its holder too > #534: reclaim of a yielded lease exactly at its expiry, not taken meanwhile, is refused: the lease is over for its holder too",
      "the lease's expiry, for its holder too > #534: reclaim of a yielded lease 1 ms after its expiry, not taken meanwhile, is refused: the lease is over for its holder too",
      "the lease's expiry, for its holder too > #534: yield of a held lease 1 ms before its expiry, not taken meanwhile, is kept",
      "the lease's expiry, for its holder too > #534: yield of a held lease exactly at its expiry, not taken meanwhile, is refused: the lease is over for its holder too",
      "the lease's expiry, for its holder too > #534: yield of a held lease 1 ms after its expiry, not taken meanwhile, is refused: the lease is over for its holder too",
      "the lease's expiry, for its holder too > #534: a holder refused exactly at its expiry takes its tree again only by acquire — a new epoch, taken over from itself — and its old lease stays refused",
      "the lease's expiry, for its holder too > #534: a holder refused 1 ms after its expiry takes its tree again only by acquire — a new epoch, taken over from itself — and its old lease stays refused",
      "the lease's expiry, for its holder too > #534: exactly at its expiry another instance's take and the holder's renewal never both win — the take stands, the renewal is refused, in either order",
      "the lease's expiry, for its holder too > #534: a renewal racing another instance's take 1 ms before its expiry: exactly one wins — the holder",
      "the lease's expiry, for its holder too > #534: a renewal racing another instance's take exactly at its expiry: exactly one wins — the taker",
      "the lease's expiry, for its holder too > #534: a renewal racing another instance's take 1 ms after its expiry: exactly one wins — the taker",
      "the lease's expiry, for its holder too > #534: a reclaim of a yielded lease racing another instance's take 1 ms before its expiry: exactly one wins — the holder",
      "the lease's expiry, for its holder too > #534: a reclaim of a yielded lease racing another instance's take exactly at its expiry: exactly one wins — the taker",
      "the lease's expiry, for its holder too > #534: a reclaim of a yielded lease racing another instance's take 1 ms after its expiry: exactly one wins — the taker",
      "the lease's expiry, for its holder too > #534: a renewal 29.999 s into the lease moves its end to a lease after the renewal, not a lease after the old end",
      "the store's time is the authority > #533: with the other instance's clock 0.5 × lease ahead, the store's time decides — no take of a live lease, the take of an expired one on time",
      "the store's time is the authority > #533: with the other instance's clock 0.5 × lease behind, the store's time decides — no take of a live lease, the take of an expired one on time",
      "the store's time is the authority > #533: with the other instance's clock 1 × lease ahead, the store's time decides — no take of a live lease, the take of an expired one on time",
      "the store's time is the authority > #533: with the other instance's clock 1 × lease behind, the store's time decides — no take of a live lease, the take of an expired one on time",
      "the store's time is the authority > #533: with the other instance's clock 10 × lease ahead, the store's time decides — no take of a live lease, the take of an expired one on time",
      "the store's time is the authority > #533: with the other instance's clock 10 × lease behind, the store's time decides — no take of a live lease, the take of an expired one on time",
      "a retired lease > a retired lease is never taken again: not by another instance, not by its holder, not after it would have expired",
      "a retired lease > a retired lease is renewed, yielded and reclaimed no more",
      "a retired lease > a yielded lease its holder retires is never taken again",
      "a retired lease > a release after the retire leaves it retired",
      "a retired lease > retiring a lost lease keeps the new holder's and retires nothing",
      "a retired lease > another tenant's tree of the same id is not retired with it",
      "a retired lease > a race of the retire and another instance's acquire while the lease is valid: the acquire is refused either way",
      "a retired lease > a race of the retire and another instance's acquire past the lease: the acquire takes it first (the retire then a no-op) or is refused for good — never both",
      "a retired lease > #520: a retire with the epoch before its holder's release and new take retires nothing — the newer lease stays held, then free",
      "a retired lease > #520: a retire with the epoch before a reclaim retires nothing — the reclaimed lease stays held, then free",
      "a retired lease > #520: released, taken by another instance, then the old holder's retire: the new holder's lease is kept, and the key is not retired",
      "a retired lease > #520: a retire of a key nobody took retires nothing: its first acquire takes it",
      "a retired lease > #520: a retired key stays retired for every instance, after any time, and a second retire changes nothing",
      "an execution's identity > #591: a new execution id is kept once — true, then false on either instance",
      "an execution's identity > #591: an id is one across tenants — kept for one, refused for another (step keys carry no tenant)",
      "an execution's identity > #591: 8 concurrent claims of one id on both instances — exactly one is true",
      "an execution's identity > #591: ids are compared exactly — a case, a prefix or a suffix is another id",
      "an execution's identity > #591: a kept id's tree takes its lease as before, and the id stays kept once the lease is released or finished",
      "a fork's link to its source (#1621) > #1621: a fork is read by its source, with its keys, by another instance; a page ends at its limit and goes on after the last",
      "a fork's link to its source (#1621) > #1621: a fork claimed with neither owner nor thread is read by its source all the same",
      "a fork's link to its source (#1621) > #1621: a fork whose id another execution has is no claim, and makes that execution no fork",
      "a fork's link to its source (#1621) > #1621: a source started with no key gets the keys the fork's claim knows it by, so an erasure by them finds it; keys it has stay",
      "a fork's link to its source (#1621) > #1621: an unfinished erasure of the source's owner, thread or tenant refuses a fork of it, by the source's own keys, and leaves nothing",
      "a fork's link to its source (#1621) > #1621: a fork of an erased source is refused for good, and leaves nothing",
      "a fork's link to its source (#1621) > #1621: a fork of an execution nobody claimed, of another tenant's, of a child and of itself is refused: no erasure would find it",
      "a tree's cancel mark > #909 AC1: requestCancel changes no lease — the holder renews and releases it, the next take is token + 1, another instance is still refused while it is held",
      "a tree's cancel mark > #1341d: requestCancel with a status transition resolves, changes no lease, and is idempotent — a repeat with another transition changes nothing (the history row is the record contract's to read, written in the mark's transaction)",
      "a tree's cancel mark > #909 AC1: requestCancel of a tree with no lease yet resolves, and its first acquire is token 1 — the mark is no lease",
      "a tree's cancel mark > #909 AC1: requestCancel twice, from both instances, resolves each time — idempotent — and a yielded lease stays yielded and reclaimable",
      "a tree's cancel mark > #909: a free lease of a cancelled tree is acquired as before, and expires and is taken over as before",
      "a tree's cancel mark > #1117: the mark kept on the tree's lease row changes no lease — a cancel before any acquire gives a first take with no takeover, a cancel of a released lease a plain take at token + 1, a cancel of a retired one leaves it retired",
      "a tree's cancel mark > #909: a cancel of another tree or another tenant's tree takes nothing from this one",
      "a tree's cancel mark > #1152: isCancelRequested is false for a tree never cancelled, another tree or another tenant's, and true from either instance once requestCancel resolved — with a lease row or a seed row",
      "a tree's cancel mark > #1152: the mark read stays true through every release, retire, take and takeover of the tree's lease — it is permanent",
      "a tree's stop mark > #1341b: stopOf is undefined for a tree never stopped, another tree or another tenant's, and the mode from either instance once requestStop resolved",
      "a tree's stop mark > #1341b: the mode only escalates — AfterStep becomes Immediate, Immediate stays when asked AfterStep again — and a repeat is idempotent",
      "a tree's stop mark > #1341b: requestStop changes no lease — the holder renews and releases it, the next take is token + 1, another instance is refused while it is held",
      "a tree's stop mark > #1341b: a stop before the tree's first acquire is a seed row — the first take is token 1, no takeover, and the mark is there",
      "a tree's stop mark > #1341b: the mark is permanent — it stays through every release, retire, take and takeover of the lease",
      "a tree's stop mark > #1341b: a stop and a cancel are two marks on one row — each is read as it was set, whichever came first, and neither lifts the other",
      "a tree's stop mark > #1341b: markedOf answers both marks of the tree's row in one read — neither, the cancel's, the stop's with its mode, or both — the same as isCancelRequested and stopOf",
      "a tree's undos and its stop > an undo begins once: the same undoId answers Begun again and is one entry, on every instance; nothing begun, the marks name no undos",
      "a tree's undos and its stop > a stop accepted first: no undo begins, of a part or of the whole tree; a cancel beside the stop, marked before or after it, lets them begin",
      "a tree's undos and its stop > a part begun before a stop: the stop is accepted, the part goes on after a takeover too, and no other undo begins",
      "a tree's undos and its stop > the whole tree's undo begun or finished refuses a stop: false, and no stop is marked",
      "a tree's undos and its stop > a stop of a held tree is accepted whatever undo has begun, and is final: every undo answers Stopped, with a cancel too, and none is finished",
      "a tree's undos and its stop > a stop accepted before the hold and asked again while the tree is held becomes final; one asked once a lift is latched does not, and the whole tree's undo refuses it",
      "a tree's undos and its stop > a finished part with no stop leaves the row empty, with a cancel too; one never begun or finished before changes nothing",
      "a tree's undos and its stop > an undo and a stop at once, round after round: one of the two came first — begun and stopped after it, or stopped; the whole tree's undo and a stop never both hold",
      "a tree's undos and its stop > a lease that is over answers LeaseLost and false, for a new undo and a begun one, and writes nothing: released, expired, another token, another holder, another tree's, none",
      "a tree's undos and its stop > a child a worker runs undoes a part under its own lease, whoever holds the root's or nobody; the whole tree's undo under it is refused as the caller's mistake",
      "a tree's undos and its stop > an Immediate pause refuses the fenced holder's undo and a child's by the root's token, not the child's; the next token above the fence begins it",
      "a tree's undos and its stop > an erased tree refuses both with ExecutionError.Erased, whatever the lease, and its marks stay",
      "a tree's undos and its stop > another tenant's tree with the same root id keeps its own undos and its own stop",
      "a tree's external pause and fence > #1341c: pauseOf is empty for a tree never paused; once requestPause resolved, both instances read the pause with its reason — an AfterStep pause raises no fence",
      "a tree's external pause and fence > #1341c: an Immediate pause fences the row's current token — and the pause is no lease operation: the holder renews and releases, the next take is token + 1, above the fence",
      "a tree's external pause and fence > #1341c: the fence only rises (GREATEST) — a later AfterStep pause, a repeat and an unpause never lower or clear it, and a higher token's Immediate pause raises it",
      "a tree's external pause and fence > #1341c: a reclaim while an Immediate pause is set inherits the fence — fencedThroughToken is the reclaimed token, read from both instances; under an AfterStep pause or after unpause a reclaim leaves the fence where it was",
      "a tree's external pause and fence > #1341c: a repeated requestPause only updates the reason, unpause clears the pause and its reason, and an unpause of a tree not paused is a no-op",
      "a tree's external pause and fence > #1341c: a pause before the tree's first acquire is a seed row — the first take is token 1, no takeover, and an Immediate pause fences nothing of it",
      "a tree's external pause and fence > #1341c: markedOf carries the pause and the fence with the cancel and stop marks, in one read",
      "a tree's external pause and fence > #1341c: a pause's mode only escalates while it lasts — a repeat asking AfterStep of an Immediate pause keeps Immediate and the reason moves — and a pause after unpause starts again at its own mode",
      "the mirror of a cluster's lease (#1341c) > #1341c: a cluster lease its holder takes back under an Immediate pause inherits the fence at its token; an acquire's does not",
      "the mirror of a cluster's lease (#1341c) > #1341c: a cluster lease taken back with no pause, or behind the row, raises no fence",
      "a tree's framework hold (#1458) > #1458: pauseOf has no hold for a tree never held; raiseFrameworkHold is read by both instances with its reason, build, epoch 1 and no liftAt — and fences the row's current token",
      "a tree's framework hold (#1458) > #1458: a repeat on a held tree changes nothing — the first reason, heldAt and epoch stay; the hold is no lease operation (the holder renews and releases, the next take is token + 1, above the fence)",
      "a tree's framework hold (#1458) > #1458: the hold and an operator's pause are two slots — setting one leaves the other, the fence only rises (GREATEST), and an AfterStep pause raises none",
      "a tree's framework hold (#1458) > #1859: markedOf answers the hold and the pause beside the cancel and stop marks as soon as each write resolved, on both instances, and none of them once each is cleared",
      "a tree's framework hold (#1458) > #1458: a reclaim while the hold is set inherits the fence — fencedThroughToken is the reclaimed token, read from both instances",
      "a tree's framework hold (#1458) > #1458: a hold before the tree's first acquire is a seed row — the first take is token 1, no takeover",
      "a tree's framework hold (#1458) > #1458: clearFrameworkHold removes the hold — pauseOf has none, the fence stays, a clear of a tree not held is a no-op, and a hold raised again is epoch 2",
      "a tree's framework hold (#1458) > #1458: latchHoldLift latches the lift's start once — none for a tree not held; the first instant stays for every retry, from either instance, and the hold stays set until it is cleared; a hold raised again latches anew",
      "a tree's framework hold (#1458) > #1843: a lift bound to a hold's epoch touches no other hold — lifted and held again meanwhile, latchHoldLift gives none and writes no liftAt, clearFrameworkHold leaves it; bound to its own epoch both do as without one",
      "a tree's framework hold (#1458) > #1458: listFrameworkHolds pages the held trees in (tenantId, rootExecutionId) order with a cursor, filters by tenant, reason and build, and lists nothing for trees never held",
      "a hold of a reason this build does not know (#1851) > #1851: a hold whose reason this build does not know is a hold — pauseOf, a repeat and the lift's latch read it unrecognised with the recorded word, until it is cleared",
      "a hold of a reason this build does not know (#1851) > #1851: listFrameworkHolds lists a hold of an unknown reason with its recorded word — unfiltered and by HoldReason.Unrecognised, never by a reason it is not",
      "a cancel bound to a tree's hold (#1552) > #1552: requestCancel bound to the hold's epoch marks a tree held at that epoch with no lift latched — true, read by both instances; a repeat bound the same answers true",
      "a cancel bound to a tree's hold (#1552) > #1552: requestCancel bound to an epoch the tree no longer holds — a lift latched, the hold cleared, held again at epoch + 1, or never held — answers false and writes no mark",
      "a cancel bound to a tree's hold (#1552) > #1552: requestCancel without a bound marks as before and answers true — held or not, lifted or not",
      "an operator's pending directive (#1529) > #1529: pendingSteerOf is empty for a tree never steered; a recorded directive is read by both instances as written, unclaimed — and is no lease operation",
      "an operator's pending directive (#1529) > #1529: a second directive replaces an unclaimed one and returns it (superseded); one that replaces a claimed directive returns none",
      "an operator's pending directive (#1529) > #1529: a claim by one call key wins once — the same key claims again as a replay, another key and another steer id get nothing, and the claim is read by both instances",
      "an operator's pending directive (#1529) > #1529: of two calls claiming one directive at once from two instances, exactly one is first",
      "an operator's pending directive (#1529) > #1529: clearSteer removes the directive only by its own id and returns it; a stale id clears nothing",
      "an operator's pending directive (#1529) > #1529: clearing a directive leaves the tree's other marks as they were: its external pause and its cancel",
      "an operator's pending directive (#1529) > #1529: a tree being cancelled or stopped, or held by the framework, takes no directive — refused, nothing written",
      "an operator's pending directive (#1529) > #1529: an erasure blocking the owner refuses the steer (ErasureInProgressError) and an erased tree refuses it for good (ExecutionError.Erased) — and markErased clears the pending directive",
      "an operator's pending directive (#1529) > #1529: a steer on a tree with no fence row yet keeps the owner and thread it names — an erasure by owner and by thread finds the tree, and its directive goes with markErased; a row's own keys are never replaced",
      "an operator's pending directive (#1529) > #1529: an erasure of the owner the row keeps blocks a steer that names another owner, and one of the owner the steer names blocks it on a row of another",
      "an erased tree's marks (#1604) > #1604: an erased tree refuses an operator's pause for good (ExecutionError.Erased) — no reason, no mode, no fence and no history row is written, whether it was paused before its erasure or never written at all",
      "an erased tree's marks (#1604) > #1604: an erased tree refuses every other mark that writes the thread's history — a cancel (with or without its row), a stop, an unpause, the framework's hold raised, latched and cleared, a directive cleared — with ExecutionError.Erased, its marks as they were",
      "an erased tree's marks (#1604) > #1604: markErased clears the framework's hold in its own write — listFrameworkHolds and pauseOf no longer show the tree, the fence stays where the hold raised it; another tree's hold is kept",
      "an erased tree's marks (#1604) > #1689 treeGoneOf: an erased tree is said to be erased, by its root and by a child's id; a live tree and an id never claimed are not",
      "the framework's holder of a tree's lease > a holder frozen past the lease loses it to the waiting instance: its signal aborts",
      "the framework's holder of a tree's lease > a live holder renews every third of the lease: the waiting call waits",
      "the framework's holder of a tree's lease > a holder waiting for remote children keeps its tree: renewed, the waiting call waits, the holder goes on at token + 1",
      "the framework's holder of a tree's lease > a release wakes the waiting call at once, without the clock",
      "the framework's holder of a tree's lease > the caller's signal ends the wait with its reason",
      "the framework's holder at the lease's expiry > #534: fence.renewNow() 1 ms before its expiry, its timers paused, is confirmed: the holder goes on",
      "the framework's holder at the lease's expiry > #534: fence.renewNow() exactly at its expiry, its timers paused, is lost: the holder stops and the tree is taken over",
      "the framework's holder at the lease's expiry > #534: fence.renewNow() 1 ms after its expiry, its timers paused, is lost: the holder stops and the tree is taken over",
      "the framework's holder at the lease's expiry > #534: the renewal before a checkpoint write 1 ms before its expiry, its timers paused, is confirmed: the holder goes on",
      "the framework's holder at the lease's expiry > #534: the renewal before a checkpoint write exactly at its expiry, its timers paused, is lost: the holder stops and the tree is taken over",
      "the framework's holder at the lease's expiry > #534: the renewal before a checkpoint write 1 ms after its expiry, its timers paused, is lost: the holder stops and the tree is taken over",
      "the framework's take of finished work > a stale instance's reclaim of a finished child's lease takes nothing and writes no takeover, also past the lease",
      "the framework's take of finished work > a take whose work ended while the store was asked gives the lease back at once and writes no takeover",
      "the framework's take of finished work > a take of work already over asks the store for nothing",
      "the framework's take of finished work > a take whose look at its work fails goes on as before: taken, and a takeover recorded",
      PING_CASE,
    ]);
  });
});
