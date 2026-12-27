/**
 * #1471 (ADR-0037, #1453 decisions 46, 118 and 122) — the engine of an actor request on the in-memory and the SQLite
 * stores: its report and its dry run, what it refuses and says, the job it leaves when a store fails, how that job is
 * read back and finished by the recovery sweep (or left to an instance that holds its key).
 */
import { describe, expect, it, vi } from "vitest";
import { actorJobReport, actorJobRun } from "../../src/app/erase-actor-run.js";
import { eraseDataIn } from "../../src/app/erase-data.js";
import {
  keptReferencesOf,
  latePausesNotice,
  openPausesOf,
} from "../../src/app/erase-actor-pauses.js";
import { erasureStatusIn } from "../../src/app/erase-jobs.js";
import { keptOf } from "../../src/app/erase-report.js";
import {
  ErasureBlockedByPausesError,
  ErasureError,
  ErasureNoKeyError,
} from "../../src/app/erase-scope.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { duringChange, leftByChange } from "../../src/core/made-change.js";
import type { EraseSurface } from "../../src/app/erase-surface.js";
import { EraseStatus, type EraseOptions, type EraseSelection } from "../../src/app/erase-types.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import {
  ErasureKind,
  ErasureStatus,
  type ErasureJob,
} from "../../src/infrastructure/execution-erasure.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import {
  ALL_KEYS,
  MID,
  RECIPIENTS,
  expiringPauseOf,
  pauseOf,
  withSeenNow,
} from "../../src/testing/contracts/paused-execution-data.js";
import { peeker } from "../../src/testing/contracts/paused-execution-mailboxes.js";
import { minutes, seconds, usd } from "../../src/units/index.js";
import type { NewTurn } from "../../src/turns/types.js";
import { answerOf } from "../../src/testing/contracts/pause-answer-data.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { BACKENDS, KEY, eraseActor, swept, type ActorBackend } from "./erase-actor.fixture.js";

const ACTOR = "emp-7";
const NOTICE_ACTOR =
  "only the identity is replaced (actor.id and assignees, and the organisation when asked): the decisions, their times and the free text an actor wrote stay, and so does every other owner's data; the external reference a channel gave a pause the actor answered or was assigned to is removed once the pause is closed, and an open pause keeps it until then; an id that is also an owner's (thread owner, tree owner, a cancel's actor) is not an actor's here: erase it with the owner selector. This is keyed pseudonymisation (GDPR Art. 4(5)): while an instance holds the anonymisationSecret / piiSecret, a low-entropy id (a staff number, an e-mail address) can be checked by brute force; it is irreversible only once the key is rotated out and destroyed (use a dedicated anonymisationSecret and high-entropy opaque actor ids)";
const OTHER_KEY = new ActorKeyring({ key: "another-anonymisation-key" });

/** A selection a caller outside the types could hand over. */
const selectionOf = (json: string): EraseSelection => JSON.parse(json) as EraseSelection;

const open = (
  backend: ActorBackend,
  pauseId: string,
  assignees: readonly string[],
  externalRef?: string,
) =>
  backend.pauses.findOrCreateByStepKey({
    ...pauseOf(pauseId, `run-1:s:1:${pauseId}`),
    tenantId: "acme",
    assignees,
    status: PauseStatus.Pending,
    ...(externalRef === undefined ? {} : { externalRef }),
  });

/** The engine's three stores and one that fails the first `fails` times it is asked to anonymise. */
const failing = (backend: ActorBackend, fails: number, over: Partial<EraseSurface> = {}) => {
  let left = fails;
  const calls = { count: 0 };
  const bad = {
    anonymiseActor: () => {
      calls.count += 1;
      if (left > 0) {
        left -= 1;
        return Promise.reject(new Error("bad store is down"));
      }
      return Promise.resolve({ rows: 1 });
    },
  };
  return {
    calls,
    surface: backend.surface({
      stores: {
        records: backend.records,
        pausedExecutions: backend.pauses,
        executionHistory: backend.history,
        bad,
      },
      ...over,
    }),
  };
};

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the engine of an actor request (%s)",
  (_name, make) => {
    it("reports the pseudonym and never the id, with nothing cancelled and nothing out of reach said away", async () => {
      const backend = make();
      await open(backend, "p-1", [ACTOR, "emp-8"], "JIRA-1");
      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(report).toStrictEqual({
        jobId: report.jobId,
        status: "completed",
        selector: { tenantId: "acme", actorPseudonym: KEY.pseudonymOf("acme", ACTOR) },
        trees: { total: 0, cancelled: 0, notSelected: 0 },
        stores: report.stores,
        kept: keptOf(backend.surface()),
        unfinishedUndo: [],
        forks: [],
        notices: [
          NOTICE_ACTOR,
          "1 open pause keeps the external reference a channel gave until it closes (p-1): the actor is or was one of the assignees, and the reference may name them",
        ],
        outOfReach: {
          tracingBackend: true,
          logs: true,
          backups: true,
          inFlightObjectStoragePuts: true,
          gitEvalCases: {
            selector: "--tenant acme",
            erasedExecutionCount: 0,
            erasedThreadCount: 0,
            sampleExecutionIds: [],
            sampleThreadIds: [],
            truncated: false,
          },
        },
      });
      expect(Object.keys(report.stores)).toStrictEqual([
        "records",
        "pausedExecutions",
        "executionHistory",
      ]);
      expect(report.stores.pausedExecutions).toStrictEqual({
        erased: {},
        tombstoned: {},
        cleared: {},
        anonymised: report.stores.pausedExecutions?.anonymised,
        notSelected: [],
      });
      expect(report.stores.pausedExecutions?.anonymised?.pauses).toBe(1);
    });

    it("a dry run says nothing but the notice when no pause or execution names the actor", async () => {
      const backend = make();
      const report = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { dryRun: true },
      );
      expect(report.notices).toStrictEqual([NOTICE_ACTOR]);
      expect(report.status).toBe(EraseStatus.DryRun);
      expect(report.selector).toStrictEqual({
        tenantId: "acme",
        actorPseudonym: KEY.pseudonymOf("acme", ACTOR),
      });
      expect(report.stores).toStrictEqual({});
      expect(report.trees).toStrictEqual({ total: 0, cancelled: 0, notSelected: 0 });
    });

    it("a dry run names the pauses it would refuse on, or move, in the singular and the plural", async () => {
      const backend = make();
      await open(backend, "p-1", [ACTOR]);
      const one = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { dryRun: true });
      expect(one.notices).toStrictEqual([
        NOTICE_ACTOR,
        "1 open pause names this actor as the one assignee: the request is refused until they are reassigned or reassignOpenPausesTo is given",
      ]);
      await open(backend, "p-2", [ACTOR]);
      await open(backend, "p-3", [ACTOR, "emp-8"], "JIRA-3");
      const two = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { dryRun: true });
      expect(two.notices[1]).toBe(
        "2 open pauses name this actor as the one assignee: the request is refused until they are reassigned or reassignOpenPausesTo is given",
      );
      expect(two.notices[2]).toBe(
        "1 open pause keeps the external reference a channel gave until it closes (p-3): the actor is or was one of the assignees, and the reference may name them",
      );
      const moved = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { dryRun: true, reassignOpenPausesTo: "emp-9" },
      );
      expect(moved.notices[1]).toBe("2 open pauses would be reassigned to reassignOpenPausesTo");
      const rest = make();
      await open(rest, "p-1", [ACTOR]);
      const single = await eraseActor(
        rest,
        { tenantId: "acme", actorId: ACTOR },
        { dryRun: true, reassignOpenPausesTo: "emp-9" },
      );
      expect(single.notices[1]).toBe("1 open pause would be reassigned to reassignOpenPausesTo");
    });

    it("a dry run says an id that is also an owner's is not replaced, trees and threads counted", async () => {
      const backend = make();
      await backend.leases.claimExecutionId({
        executionId: "e-1",
        tenantId: "acme",
        ownerId: ACTOR,
        threadId: "t-1",
      });
      const one = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { dryRun: true });
      expect(one.notices).toStrictEqual([
        NOTICE_ACTOR,
        "this id is also an owner: 1 execution tree and 1 thread keep it as their owner key (the thread owner, the tree's owner, the actor of a cancel) — this request does not replace it, the owner selector erases it",
      ]);
      await backend.leases.claimExecutionId({
        executionId: "e-2",
        tenantId: "acme",
        ownerId: ACTOR,
        threadId: "t-2",
      });
      const two = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { dryRun: true });
      expect(two.notices[1]).toContain("2 execution trees and 2 threads keep it");
      const treesOnly = make();
      await treesOnly.leases.claimExecutionId({
        executionId: "e-1",
        tenantId: "acme",
        ownerId: ACTOR,
      });
      const bare = await eraseActor(
        treesOnly,
        { tenantId: "acme", actorId: ACTOR },
        { dryRun: true },
      );
      expect(bare.notices[1]).toContain("1 execution tree and 0 threads keep it");
    });

    it("refuses a request whose texts are no text, or whose reassignment is the actor itself", async () => {
      const backend = make();
      const run = (selection: EraseSelection, options?: EraseOptions) =>
        eraseDataIn(backend.surface(), selection, options);
      await expect(run(selectionOf('{"actorId":""}'))).rejects.toThrow(
        new ErasureError("actorId is a non-empty text"),
      );
      await expect(run(selectionOf('{"actorId":7}'))).rejects.toThrow(
        "actorId is a non-empty text",
      );
      await expect(run(selectionOf('{"tenantId":"","actorId":"a"}'))).rejects.toThrow(
        "tenantId is a non-empty text",
      );
      await expect(run({ actorId: "a" }, { reassignOpenPausesTo: "" })).rejects.toThrow(
        "reassignOpenPausesTo is a non-empty text",
      );
      await expect(run({ actorId: "a" }, { reassignOpenPausesTo: "a" })).rejects.toThrow(
        "reassignOpenPausesTo is another assignee than the actor",
      );
      expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
    });

    it("refuses an instance with no key, in words, before anything is read", async () => {
      const backend = make();
      const refused = await eraseDataIn(
        backend.surface({ keyring: undefined }),
        { actorId: ACTOR },
        { dryRun: true },
      ).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ErasureNoKeyError);
      expect(refused).toHaveProperty(
        "message",
        "an actor cannot be anonymised here: name @DatabaseStorage({ anonymisationSecret }) or piiSecret, the same on every instance",
      );
    });

    it("anonymises the notices of a pause's mailboxes in the tenant, and no other tenant's", async () => {
      const backend = make();
      for (const tenantId of ["default", "other"]) {
        await backend.pauses.findOrCreateByStepKey({
          ...expiringPauseOf("pause-a"),
          tenantId,
        });
        await backend.pauses.markSentByTenantIdAndPauseId(tenantId, "pause-a", RECIPIENTS);
        await backend.pauses.reassignByTenantIdAndPauseId(
          tenantId,
          "pause-a",
          await withSeenNow(backend.pauses, "pause-a", {
            pauseId: "pause-b",
            assignees: [ACTOR, "emp-8"],
          }),
          MID,
          RECIPIENTS,
        );
        await backend.pauses.markSentByTenantIdAndPauseId(tenantId, "pause-b", RECIPIENTS);
      }
      const noticesText = async () => JSON.stringify(await peeker(backend.pauses)([...ALL_KEYS]));
      const before = await noticesText();
      expect(before.split(ACTOR).length).toBeGreaterThan(2);
      const report = await eraseActor(backend, { tenantId: "default", actorId: ACTOR }, undefined, {
        stores: { pausedExecutions: backend.pauses },
      });
      expect(report.stores.pausedExecutions?.anonymised?.pause_notices).toBeGreaterThan(0);
      const after = JSON.parse(await noticesText()) as {
        mailbox: { tenantId: string; notices: unknown };
      }[];
      for (const claim of after) {
        const text = JSON.stringify(claim.mailbox.notices);
        expect(text.includes(ACTOR)).toBe(claim.mailbox.tenantId === "other");
      }
    });

    it("anonymises the history and the status log of the tenant that asked, and no other tenant's", async () => {
      const backend = make();
      const threads = new Map<string, string>();
      for (const tenantId of ["acme", "other"]) {
        await backend.history.save(
          recordOf(`h-${tenantId}`, { tenantId, pauses: [answerOf(ACTOR, true, `k-${tenantId}`)] }),
        );
        const thread = await backend.records.createThread({ workflow: "wf", tenantId });
        threads.set(tenantId, thread);
        await backend.records.append(logTurn(tenantId, thread), { actor: ACTOR, reason: "go" });
      }
      const pseudonym = KEY.pseudonymOf("acme", ACTOR);
      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(report.stores.executionHistory?.anonymised).toStrictEqual({ execution_history: 1 });
      expect(report.stores.records?.anonymised?.thread_status_transitions).toBe(1);
      const text = async (tenantId: string) =>
        JSON.stringify([
          await backend.history.findByTenantIdAndExecutionId(tenantId, `h-${tenantId}`),
          await backend.records.statusHistory(tenantId, threads.get(tenantId) ?? ""),
        ]);
      expect(await text("acme")).not.toContain(ACTOR);
      expect(await text("acme")).toContain(pseudonym);
      expect(await text("other")).toContain(ACTOR);
      const again = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(again.stores.executionHistory?.anonymised).toStrictEqual({ execution_history: 0 });
      const org = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { anonymiseOrgId: true },
      );
      expect(org.stores.executionHistory?.anonymised).toStrictEqual({ execution_history: 0 });
      expect(await text("acme")).not.toContain("holding-hq");
      expect(await text("other")).toContain("holding-hq");
    });

    it("refuses a store that names actors and cannot anonymise them, before a job is opened", async () => {
      const backend = make();
      const refusal = await eraseActor(backend, { actorId: ACTOR }, undefined, {
        stores: { ledger: new Silent() },
      }).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ErasureError);
      expect(refusal).toHaveProperty(
        "message",
        "the ledger store (Silent) names actors and cannot anonymise them: it has no anonymiseActor",
      );
      expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
    });

    it("refuses a store that holds personal data and cannot erase it, before a job is opened", async () => {
      const backend = make();
      const refusal = await eraseDataIn(
        backend.surface({ stores: { ledger: new Silent() } }),
        {},
      ).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ErasureError);
      expect(refusal).toHaveProperty(
        "message",
        "the ledger store (Silent) holds personal data and cannot erase it: it has no eraseData",
      );
      expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
    });

    it("a store with a data map of nothing but kept collections needs neither", async () => {
      const backend = make();
      const report = await eraseDataIn(backend.surface({ stores: { ledger: new Quiet() } }), {
        tenantId: "acme",
      });
      expect(report.status).toBe(EraseStatus.Completed);
      expect(
        (
          await eraseActor(backend, { actorId: ACTOR }, undefined, {
            stores: { ledger: new Quiet() },
          })
        ).status,
      ).toBe(EraseStatus.Completed);
    });

    it("refuses to move pauses when the instance cannot reassign, and names the sole pauses when none is given", async () => {
      const backend = make();
      await open(backend, "p-1", [ACTOR]);
      await expect(
        eraseActor(
          backend,
          { tenantId: "acme", actorId: ACTOR },
          { reassignOpenPausesTo: "emp-9" },
        ),
      ).rejects.toThrow(new ErasureError("this instance cannot reassign pauses"));
      const refused = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }).catch(
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(ErasureBlockedByPausesError);
      expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
    });

    it("a pause that cannot be read, whoever's it is, does not stop the request: the report says that the list is not whole", async () => {
      const backend = make();
      await open(backend, "p-1", [ACTOR, "emp-8"], "JIRA-1");
      const listing = vi.spyOn(backend.pauses, "findPageByTenantId");
      listing.mockRejectedValue(new Error("damaged row of emp-9"));
      const notWhole = (own: string) =>
        `the open pauses that keep an external reference could not all be listed: one that is not named above may keep a reference that names the actor until it closes${own}; repeat the request to list them again`;

      const dry = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { dryRun: true });
      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });

      expect(dry.notices).toStrictEqual([NOTICE_ACTOR, notWhole(" (the actor's own: p-1)")]);
      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.notices).toStrictEqual([NOTICE_ACTOR, notWhole(" (the actor's own: p-1)")]);

      const nobody = await eraseActor(backend, { tenantId: "acme", actorId: "emp-1" });
      expect(nobody.notices).toStrictEqual([NOTICE_ACTOR, notWhole("")]);
    });

    it("says the pauses opened while the request ran, whose only assignee is now the pseudonym", async () => {
      const backend = make();
      const late = {
        anonymiseActor: async () => {
          await open(backend, "late-1", [KEY.pseudonymOf("acme", ACTOR)]);
          return {};
        },
      };
      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, undefined, {
        stores: { records: backend.records, pausedExecutions: backend.pauses, late },
      });
      expect(report.notices).toStrictEqual([
        NOTICE_ACTOR,
        "1 open pause has only the anonymised actor as the one assignee (opened while the request ran: late-1): reassign it (app.reassignPause)",
      ]);
    });

    it("says which open pauses keep a reference that may name the actor, five ids shown: none without one, none of another actor's", async () => {
      const backend = make();
      for (const at of [1, 2, 3, 4, 5, 6])
        await open(backend, `p-${String(at)}`, [ACTOR, "emp-8"], `JIRA-${String(at)}`);
      await open(backend, "p-7", [ACTOR, "emp-8"]);
      await open(backend, "p-8", ["emp-8"], "JIRA-8");
      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(report.notices).toStrictEqual([
        NOTICE_ACTOR,
        "6 open pauses keep the external reference a channel gave until they close (p-1, p-2, p-3, p-4, p-5, …): the actor is or was one of the assignees, and the reference may name them",
      ]);
    });

    it("a request that failed in a store leaves its job running, reported with its pseudonym and the stores done", async () => {
      const backend = make();
      await open(backend, "p-1", [ACTOR, "emp-8"]);
      const { surface } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow(
        "bad store is down",
      );
      const [job] = await backend.leases.unfinishedErasures(5);
      expect(job?.status).toBe(ErasureStatus.Erasing);
      const jobId = job?.jobId ?? "";
      const status = await erasureStatusIn(surface, jobId);
      expect(status?.status).toBe(EraseStatus.Running);
      expect(status?.jobId).toBe(jobId);
      expect(status?.selector).toStrictEqual({
        tenantId: "acme",
        actorPseudonym: KEY.pseudonymOf("acme", ACTOR),
      });
      expect(Object.keys(status?.stores ?? {})).toStrictEqual([
        "records",
        "pausedExecutions",
        "executionHistory",
      ]);
      expect(status?.notices).toStrictEqual([NOTICE_ACTOR]);
    });

    it("asking again for the same actor resumes that job and skips the stores that are done", async () => {
      const backend = make();
      const { surface, calls } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      const [job] = await backend.leases.unfinishedErasures(5);
      await backend.clock.advance(minutes(2));
      const report = await eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR });
      expect(report.jobId).toBe(job?.jobId);
      expect(report.status).toBe(EraseStatus.Completed);
      expect(calls.count).toBe(2);
      expect(await erasureStatusIn(surface, report.jobId)).toStrictEqual(report);
    });

    it("refuses the organisation for an actor whose job already runs without it", async () => {
      const backend = make();
      const { surface } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      await backend.clock.advance(minutes(2));
      await expect(
        eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR }, { anonymiseOrgId: true }),
      ).rejects.toThrow(
        new ErasureError(
          "a request for this actor is already running without its organisation: ask again for the organisation once it has completed",
        ),
      );
    });

    it("another instance's request for the same actor is said to run, not run twice", async () => {
      const backend = make();
      const { surface } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      const report = await eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR });
      expect(report.status).toBe(EraseStatus.Running);
      expect(Object.keys(report.stores)).toStrictEqual([
        "records",
        "pausedExecutions",
        "executionHistory",
      ]);
      expect(report.notices).toStrictEqual([NOTICE_ACTOR]);
    });

    it("a tenant's erasure calls its actors' unfinished jobs off, and they read back as cancelled", async () => {
      const backend = make();
      const { surface } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      const [job] = await backend.leases.unfinishedErasures(5);
      await eraseDataIn(backend.surface({ stores: {} }), { tenantId: "acme" });
      const status = await erasureStatusIn(surface, job?.jobId ?? "");
      expect(status?.status).toBe(EraseStatus.Cancelled);
      expect(status?.selector.tenantId).toBe("acme");
    });

    it("#1400: a store that answers nothing never passes for an anonymised one", async () => {
      const backend = make();
      const silent = { anonymiseActor: () => Promise.resolve(undefined) };

      await expect(
        eraseDataIn(backend.surface({ stores: { silent } }), {
          tenantId: "acme",
          actorId: ACTOR,
        }),
      ).rejects.toThrow("the silent store did not say what it did: its anonymiseActor");

      expect(await backend.leases.unfinishedErasures(5)).toHaveLength(1);
    });

    it("the sweep leaves an actor job to an instance that holds the key, and tells nothing of it", async () => {
      const backend = make();
      const { surface, calls } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      await backend.clock.advance(minutes(2));
      const told: string[] = [];
      const state = { failed: new Map(), onFailure: (t: string) => told.push(t) };
      const keyless = backend.surface({ keyring: undefined });
      expect(await swept(keyless, state)).toBe(0);
      expect(told).toStrictEqual([]);
      expect([...state.failed.keys()]).toHaveLength(1);
      expect(calls.count).toBe(1);
      expect(await swept(failingSurface(surface), state)).toBe(0);
    });

    it("#786: a job sealed under a key an instance does not hold is left as that; one a store failed is left as failed", async () => {
      const backend = make();
      const { surface } = failing(backend, 2);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      await backend.clock.advance(minutes(2));
      const leftBy = async (over: Partial<EraseSurface>): Promise<readonly unknown[]> => {
        const left: unknown[] = [];
        await swept(
          { ...surface, ...over },
          {
            onLeft: (_job, why) => {
              left.push(why);
              return Promise.resolve();
            },
          },
        );
        return left;
      };
      const elsewhere = { reason: WakeRefusalReason.Blocked, isKeyMissing: true };
      expect(await leftBy({ keyring: undefined })).toStrictEqual([elsewhere]);
      expect(await leftBy({ keyring: OTHER_KEY })).toStrictEqual([elsewhere]);
      expect(await leftBy({})).toStrictEqual([{ reason: WakeRefusalReason.Failed }]);
    });

    it("the sweep finishes an actor job with the key that sealed it, and a tenant job needs no key", async () => {
      const backend = make();
      const { surface } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      await backend.leases.openErasure({
        jobId: "tenant-job",
        selector: { kind: ErasureKind.Tenant, tenantId: "other" },
        options: "{}",
      });
      await backend.clock.advance(minutes(2));
      const told: string[] = [];
      const state = { failed: new Map(), onFailure: (t: string) => told.push(t) };
      expect(await swept(backend.surface({ keyring: undefined, stores: {} }), state)).toBe(1);
      expect(await swept(surface)).toBe(1);
      expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
    });

    it("the sweep tells a job it cannot finish when the key is not the one that sealed it", async () => {
      const backend = make();
      const { surface } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      await backend.clock.advance(minutes(2));
      const told: string[] = [];
      const state = { failed: new Map(), onFailure: (t: string) => told.push(t) };
      expect(await swept(backend.surface({ keyring: OTHER_KEY }), state)).toBe(0);
      expect(told).toHaveLength(1);
      expect(told[0]).toContain(
        "the actor of this request cannot be read: the key it was sealed under is not this instance's",
      );
      expect(told[0]).not.toContain(ACTOR);
    });

    it("a job whose rewrite was taken is rebuilt from its seal, and left when the seal cannot be opened", async () => {
      const backend = make();
      const { surface } = failing(backend, 1);
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow();
      backend.dropRewrites("acme");
      await backend.clock.advance(minutes(2));
      const told: string[] = [];
      const state = { failed: new Map(), onFailure: (t: string) => told.push(t) };
      expect(await swept(backend.surface({ keyring: OTHER_KEY }), state)).toBe(0);
      expect(told[0]).toContain(
        "this actor request has no rewrite on record and its actor cannot be read with this instance's key: it is left for an instance whose key opens it",
      );
      expect(await swept(surface)).toBe(1);
    });
  },
);

/** The surface with one more look of the same stores: what another instance with the key would hold. */
const failingSurface = (surface: EraseSurface): EraseSurface => surface;

/** A store that keeps personal data and can neither erase nor anonymise it. */
class Silent {
  readonly kind = "silent";
  static readonly dataMap = {
    collections: {
      people: {
        erasure: "delete",
        keys: { tenant: "tenant_id" },
        columns: { who: "identity", tenant_id: "none" },
        actorColumns: ["who"],
      },
    },
  } as const;
}

/** A store of nothing but amounts: nothing to erase, nobody to anonymise. */
class Quiet {
  readonly kind = "quiet";
  static readonly dataMap = {
    collections: {
      totals: { erasure: "keep", keys: {}, columns: { spent: "amount", scope: "none" } },
    },
  } as const;
}

describe("#1471: the open pauses of an actor", () => {
  it("are the pending pauses of every store that tells, the sole assignee marked", async () => {
    const backend = BACKENDS[0]?.() ?? failed();
    await open(backend, "p-sole", [ACTOR]);
    await open(backend, "p-shared", [ACTOR, "emp-8"]);
    await open(backend, "p-other", ["emp-8"]);
    const found = await openPausesOf(backend.surface(), "acme", ACTOR);
    expect(found.toSorted((a, b) => a.pauseId.localeCompare(b.pauseId))).toStrictEqual([
      { pauseId: "p-shared", isSoleAssignee: false },
      { pauseId: "p-sole", isSoleAssignee: true },
    ]);
    expect(
      await openPausesOf(backend.surface({ stores: { plain: {} } }), "acme", ACTOR),
    ).toStrictEqual([]);
  });

  it("keptReferencesOf handles partial store interfaces, paginates across cursors, and excludes already-read pauses when a later page fails", async () => {
    const backend = BACKENDS[0]?.() ?? failed();
    const onlyOpen = { openPausesOf: () => Promise.resolve([]) };
    const pagesOnlySpy = vi.fn(() => Promise.resolve({ pauses: [], next: undefined }));
    const onlyPages = { findPageByTenantId: pagesOnlySpy };
    expect(
      await keptReferencesOf(
        backend.surface({ stores: { onlyOpen, onlyPages } }),
        "acme",
        new Set([ACTOR]),
      ),
    ).toStrictEqual({ pauseIds: [], isComplete: true });
    expect(pagesOnlySpy).not.toHaveBeenCalled();

    const matching = {
      ...pauseOf("p-page-2", "run-1:s:1:p-page-2"),
      tenantId: "acme",
      assignees: [ACTOR],
      status: PauseStatus.Pending,
      externalRef: "JIRA-PAGE-2",
    };
    const pagedCalls: (string | undefined)[] = [];
    const paged = {
      openPausesOf: () => Promise.resolve([]),
      findPageByTenantId: (_tenantId: string, _filter: unknown, _limit: number, after?: string) => {
        pagedCalls.push(after);
        return after === undefined
          ? Promise.resolve({ pauses: [], next: "cursor-2" })
          : Promise.resolve({ pauses: [matching], next: undefined });
      },
    };
    expect(
      await keptReferencesOf(backend.surface({ stores: { paged } }), "acme", new Set([ACTOR])),
    ).toStrictEqual({ pauseIds: ["p-page-2"], isComplete: true });
    expect(pagedCalls).toStrictEqual([undefined, "cursor-2"]);

    const p1 = {
      ...pauseOf("p-1", "run-1:s:1:p-1"),
      tenantId: "acme",
      assignees: [ACTOR],
      status: PauseStatus.Pending,
      externalRef: "JIRA-1",
    };
    const p2 = {
      ...pauseOf("p-2", "run-1:s:1:p-2"),
      tenantId: "acme",
      assignees: [ACTOR],
      status: PauseStatus.Pending,
      externalRef: "JIRA-2",
    };
    const failingPage = {
      openPausesOf: () => Promise.resolve([]),
      findPageByTenantId: (_tenantId: string, _filter: unknown, _limit: number, after?: string) =>
        after === undefined
          ? Promise.resolve({ pauses: [p1], next: "cursor-2" })
          : Promise.reject(new Error("page 2 broke")),
    };
    const drySurface = backend.surface({ stores: { failingPage } });
    await open(backend, "p-1", [ACTOR, "emp-8"], "JIRA-1");
    await open(backend, "p-2", [ACTOR, "emp-8"], "JIRA-2");
    const found = await keptReferencesOf(drySurface, "acme", new Set([ACTOR]));
    expect(found).toStrictEqual({ pauseIds: ["p-1"], isComplete: false });
    const listing = vi
      .spyOn(backend.pauses, "findPageByTenantId")
      .mockImplementation((_t, _filter, _limit, after) =>
        after === undefined
          ? Promise.resolve({ pauses: [p1], next: "cursor-2" })
          : Promise.reject(new Error("page 2 broke")),
      );
    const dry = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { dryRun: true });
    expect(dry.notices[2]).toContain("(the actor's own: p-2)");
    expect(dry.notices[2]).not.toContain("p-1");
    listing.mockRestore();
  });

  it("are said in a sentence naming at most five of them, and none when nobody is left sole", () => {
    expect(latePausesNotice([])).toBeUndefined();
    expect(latePausesNotice([{ pauseId: "p-1", isSoleAssignee: false }])).toBeUndefined();
    expect(latePausesNotice([{ pauseId: "p-1", isSoleAssignee: true }])).toBe(
      "1 open pause has only the anonymised actor as the one assignee (opened while the request ran: p-1): reassign it (app.reassignPause)",
    );
    const many = Array.from({ length: 6 }, (_, i) => ({
      pauseId: `p-${String(i)}`,
      isSoleAssignee: true,
    }));
    expect(latePausesNotice(many)).toBe(
      "6 open pauses have only the anonymised actor as the one assignee (opened while the request ran: p-0, p-1, p-2, p-3, p-4, …): reassign them (app.reassignPause)",
    );
    expect(latePausesNotice(many.slice(0, 5))).toBe(
      "5 open pauses have only the anonymised actor as the one assignee (opened while the request ran: p-0, p-1, p-2, p-3, p-4): reassign them (app.reassignPause)",
    );
  });
});

function failed(): never {
  throw new Error("a backend");
}

/** An anonymisable store that counts and can steal the job from its runner while the scrub looks at it. */
const countingStore = () => {
  const state = { calls: 0 };
  return {
    state,
    store: {
      anonymiseActor: () => {
        state.calls += 1;
        return Promise.resolve({ rows: 1 });
      },
    },
  };
};

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the rest of the actor engine (%s)",
  (_name, make) => {
    const jobOf = async (backend: ActorBackend, over: Partial<ErasureJob> = {}) => {
      const [rewrite] = KEY.rewritesOf("acme", ACTOR, {
        pseudonym: KEY.pseudonymOf("acme", ACTOR),
        anonymiseOrgId: false,
      });
      const job = await backend.leases.openErasure({
        jobId: "job-actor",
        selector: { kind: ErasureKind.Actor, tenantId: "acme", lookupHash: rewrite.lookupHash },
        options: "{}",
        actor: { sealedActorId: KEY.seal(ACTOR, "job-actor"), rewrites: [rewrite] },
      });
      return { ...job, ...over };
    };

    it("will not run, or report, a job that is not an actor's", async () => {
      const backend = make();
      const tenantJob = await backend.leases.openErasure({
        jobId: "job-tenant",
        selector: { kind: ErasureKind.Tenant, tenantId: "acme" },
        options: "{}",
      });
      const surface = backend.surface();
      await expect(actorJobRun(surface, tenantJob)).rejects.toThrow(
        new ErasureError("not an actor request"),
      );
      await expect(actorJobReport(surface, tenantJob)).rejects.toThrow(
        new ErasureError("not an actor request"),
      );
    });

    it("will not run an actor job on an instance with no key", async () => {
      const backend = make();
      const job = await jobOf(backend);
      await expect(actorJobRun(backend.surface({ keyring: undefined }), job)).rejects.toThrow(
        ErasureNoKeyError,
      );
    });

    it("will not run a job whose seal is gone, naming the key", async () => {
      const backend = make();
      const job = await jobOf(backend, { sealedActorId: undefined });
      await expect(actorJobRun(backend.surface(), job)).rejects.toThrow(
        new ErasureError(
          "the actor of this request cannot be read: the key it was sealed under is not this instance's",
        ),
      );
    });

    it("tells the job's state with the pseudonym on record, or with none when the rewrite is gone", async () => {
      const backend = make();
      const job = await jobOf(backend);
      const claimed = await backend.leases.claimErasure(job.jobId, seconds(60));
      await backend.leases.finishErasure(claimed ?? failed(), "not a report");
      const surface = backend.surface();
      const done = await erasureStatusIn(surface, job.jobId);
      expect(done?.status).toBe(EraseStatus.Completed);
      expect(done?.selector).toStrictEqual({
        tenantId: "acme",
        actorPseudonym: KEY.pseudonymOf("acme", ACTOR),
      });
      expect(done?.trees).toStrictEqual({ total: 0, cancelled: 0, notSelected: 0 });
      backend.dropRewrites("acme");
      const lost = await actorJobReport(
        surface,
        (await backend.leases.erasureJobOf(job.jobId)) ?? failed(),
      );
      expect(lost.selector).toStrictEqual({ tenantId: "acme", actorPseudonym: "" });
    });

    it("skips the stores a resumed job has done, and a store with no data map is neither refused nor asked", async () => {
      const backend = make();
      const first = countingStore();
      const { surface } = failing(backend, 1, {
        stores: {
          first: first.store,
          plain: {},
          bad: {
            anonymiseActor: () => {
              throw new Error("bad store is down");
            },
          },
        },
      });
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow(
        "bad store is down",
      );
      await backend.clock.advance(minutes(2));
      await expect(eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR })).rejects.toThrow(
        "bad store is down",
      );
      expect(first.state.calls).toBe(1);
    });

    it("says it was taken over in the scrub, after every store ran", async () => {
      const backend = make();
      const first = countingStore();
      const scrub = {
        scrubStorage: async () => {
          await backend.clock.advance(minutes(2));
          await backend.leases.claimErasure(
            (await backend.leases.unfinishedErasures(1))[0]?.jobId ?? "",
            seconds(60),
          );
          return { file: "/data/x.db", isClean: true };
        },
      };
      await expect(
        eraseDataIn(backend.surface({ stores: { first: first.store, scrub } }), {
          tenantId: "acme",
          actorId: ACTOR,
        }),
      ).rejects.toThrow(
        new ErasureError("another instance took this erasure over: call it again for its report"),
      );
      expect(first.state.calls).toBe(1);
    });

    it("tells a completed request as it ended, the notice of a late pause included", async () => {
      const backend = make();
      const late = {
        anonymiseActor: async () => {
          await open(backend, "late-1", [KEY.pseudonymOf("acme", ACTOR)]);
          return {};
        },
      };
      const surface = backend.surface({
        stores: { pausedExecutions: backend.pauses, late },
      });
      const report = await eraseDataIn(surface, { tenantId: "acme", actorId: ACTOR });
      expect(report.notices).toHaveLength(2);
      expect(await erasureStatusIn(surface, report.jobId)).toStrictEqual(report);
    });

    it("hands the stores the organisation flag a request raised before, even when this one does not", async () => {
      const backend = make();
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { anonymiseOrgId: true });
      const opened: boolean[] = [];
      const open_ = backend.leases.openErasure.bind(backend.leases);
      backend.leases.openErasure = (request) => {
        opened.push(request.actor?.rewrites[0].anonymiseOrgId ?? false);
        return open_(request);
      };
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(opened).toStrictEqual([true]);
    });

    it("refuses naming the pauses it could not move, never what the refusal said, and keeps the ones it moved", async () => {
      const backend = make();
      await open(backend, "p-ok", [ACTOR]);
      await open(backend, "p-held", [ACTOR]);
      const moved: string[] = [];
      const refusal = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { reassignOpenPausesTo: "emp-9" },
        {
          reassign: (_tenant, pauseId) => {
            if (pauseId === "p-held") return Promise.reject(new Error(`secret detail of ${ACTOR}`));
            moved.push(pauseId);
            return Promise.resolve();
          },
        },
      ).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ErasureError);
      expect(refusal).toHaveProperty(
        "message",
        "1 open pause could not be moved (p-held): the request was refused before anything was anonymised; the pauses already moved stay moved; whether p-held moved is not known",
      );
      expect(moved).toStrictEqual(["p-ok"]);
      // #1626 G2: refused, but not with nothing changed
      expect(leftByChange(refusal)).toBe(true);
      expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
    });

    it.each([
      ["the store's answer was lost", () => new Error("connection reset")],
      [
        "a refusal thrown after the move",
        () => duringChange(new PauseError.UnknownPause({ message: "no such pause" })),
      ],
    ])(
      "#1626 L1: %s: none is known to have stayed, so the request is not a plain refusal",
      async (_what, failure) => {
        const backend = make();
        await open(backend, "p-1", [ACTOR]);
        const refusal = await eraseActor(
          backend,
          { tenantId: "acme", actorId: ACTOR },
          { reassignOpenPausesTo: "emp-9" },
          { reassign: () => Promise.reject(failure()) },
        ).catch((error: unknown) => error);

        expect(refusal).toBeInstanceOf(ErasureError);
        expect(leftByChange(refusal)).toBe(true);
      },
    );

    it("says how many pauses it could not move, in the plural, with their ids", async () => {
      const backend = make();
      await open(backend, "p-1", [ACTOR]);
      await open(backend, "p-2", [ACTOR]);
      const refusal = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { reassignOpenPausesTo: "emp-9" },
        {
          reassign: () => Promise.reject(new PauseError.UnknownPause({ message: "no such pause" })),
        },
      ).catch((error: unknown) => error);
      expect(refusal).toHaveProperty(
        "message",
        expect.stringMatching(
          /^2 open pauses could not be moved \((p-1, p-2|p-2, p-1)\): the request was refused before anything was anonymised; the pauses already moved stay moved$/,
        ),
      );
      // #1626 G2: none moved, so nothing was changed
      expect(leftByChange(refusal)).toBe(false);
    });

    it("says in its report, as stored, how many pauses it moved", async () => {
      const backend = make();
      await open(backend, "p-1", [ACTOR]);
      await open(backend, "p-2", [ACTOR]);
      const report = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { reassignOpenPausesTo: "emp-9" },
        { reassign: () => Promise.resolve() },
      );
      expect(report.notices).toContain(
        "2 open pauses reassigned to reassignOpenPausesTo as system:erasure (the target's permitReassign was bypassed): the erased actor was their one assignee",
      );
      expect(await erasureStatusIn(backend.surface(), report.jobId)).toStrictEqual(report);
    });

    it("keeps the organisation flag once a request raised it", async () => {
      const backend = make();
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { anonymiseOrgId: true });
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      const [rewrite] = KEY.lookupHashesOf("acme", ACTOR);
      expect((await backend.leases.actorRewriteOf("acme", [rewrite ?? ""]))?.anonymiseOrgId).toBe(
        true,
      );
    });

    it.each([
      ["names an actor column", { who: "payload", tenant_id: "none" }, ["who"]],
      ["has an identity column", { who: "identity", tenant_id: "none" }, undefined],
    ] as const)(
      "refuses a store that %s and cannot anonymise it",
      async (_what, columns, actors) => {
        const backend = make();
        const refusal = await eraseActor(backend, { actorId: ACTOR }, undefined, {
          stores: { ledger: personal(columns, actors) },
        }).catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(ErasureError);
      },
    );

    it("lists multiple unclear pauses comma-separated and reports plain refusal when a subset fails with a known-unchanged error", async () => {
      const backend = make();
      await open(backend, "p-1", [ACTOR]);
      await open(backend, "p-2", [ACTOR]);
      const unclear = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { reassignOpenPausesTo: "emp-9" },
        { reassign: () => Promise.reject(new Error("connection reset")) },
      ).catch((error: unknown) => error);
      expect(unclear).toBeInstanceOf(ErasureError);
      expect(unclear).toHaveProperty(
        "message",
        expect.stringMatching(/; whether (p-1, p-2|p-2, p-1) moved is not known$/),
      );

      const partial = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { reassignOpenPausesTo: "emp-9" },
        {
          reassign: (_tenant, pauseId) =>
            pauseId === "p-2"
              ? Promise.reject(new PauseError.UnknownPause({ message: "no such pause" }))
              : Promise.resolve(),
        },
      ).catch((error: unknown) => error);
      expect(partial).toBeInstanceOf(ErasureError);
      expect(leftByChange(partial)).toBe(true);
      expect(partial).toHaveProperty("message", expect.not.stringContaining("not known"));
    });

    it("accepts a store whose collections hold neither, and one with no collections", async () => {
      const backend = make();
      const report = await eraseActor(backend, { actorId: ACTOR }, undefined, {
        stores: {
          kept: personal({ note: "payload", tenant_id: "none" }, undefined),
          empty: emptyMap(),
        },
      });
      expect(report.status).toBe(EraseStatus.Completed);
    });
  },
);

/** A store whose data map has the collections given. */
const storeWith = (collections: Record<string, unknown>) => {
  class Held {
    readonly kind = "held";
    static readonly dataMap = { collections };
  }
  return new Held();
};

/** A store with one kept collection whose columns are as given. */
const personal = (columns: Record<string, string>, actorColumns: readonly string[] | undefined) =>
  storeWith({
    people: {
      erasure: "keep",
      keys: { tenant: "tenant_id" },
      columns,
      ...(actorColumns === undefined ? {} : { actorColumns }),
    },
  });

const emptyMap = () => storeWith({});

const logTurn = (tenantId: string, threadId: string): NewTurn => ({
  runId: null,
  threadId,
  tenantId,
  workflow: "wf",
  task: "do",
  replyWith: "r",
  status: "running",
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "v1",
  modelVersion: "m",
  replayOf: null,
  configVersion: null,
  configHash: null,
});
