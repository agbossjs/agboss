/**
 * #334: without `@Application({ piiKeyField })` each root execution makes its field tokens with a
 * key of its own, kept in its checkpoint and handed to its children — a pause resumed, or a crash
 * recovered, on another instance gives one value the same token; the application's key (or the
 * test's) changes nothing and puts no key in the checkpoint.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ExecutionLeaseLostError } from "../../src/index.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { tokenOf } from "../../src/pii/tokens.js";
import { callTool, replyWith, testWith, type ModelRequest } from "../../src/testing/index.js";
import { withInstancePiiKeys } from "../../src/testing/pii-parts.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { ends, kill, levers, resetRecovery } from "../infrastructure/fixtures/recovery.workflow.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import {
  DeskAgent,
  DeskNoteDto,
  DeskStart,
  FollowUpAgent,
  InstanceKeyApplication,
  LookupTool,
  resetSavedKeys,
  savedKeys,
  SlowLookupTool,
} from "./instance-key.fixture.js";

const AUTHOR = "zoe-7";
const MESSAGE = { text: "who is this? zoe-7" };
const EXECUTION = { execution: { userId: AUTHOR } };
const APPROVE = { approved: true };

const instanceKeyed = testWith(
  InstanceKeyApplication,
  withInstancePiiKeys({ storage: "listed", instances: 2 }),
);
const testKeyed = testWith(InstanceKeyApplication, { storage: "listed" });

beforeEach(() => {
  resetRecovery();
  resetSavedKeys();
});

/** The test's two instances. */
function pair(apps: readonly TestApp[]): readonly [TestApp, TestApp] {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  return [first, second];
}

/** The user-id tokens each request carried. */
const authorTokens = (requests: readonly ModelRequest[]): readonly (readonly string[])[] =>
  requests.map((request) => tokensIn(requestText(request), "user-id"));

/** The keys the checkpoints held, without repeats. */
const keysSaved = (): readonly (string | null)[] => [...new Set(savedKeys)];

describe("#334 AC1, AC3: a key per root execution, on any instance", () => {
  instanceKeyed(
    "a paused execution resumed on the other instance gives the same value the same token",
    async ({ apps, mockModel }) => {
      const desk = mockModel(DeskAgent).thenReturn(
        callTool(LookupTool, { author: AUTHOR }),
        replyWith(DeskNoteDto, { text: "found", author: AUTHOR }),
      );
      mockModel(FollowUpAgent).thenReturn(replyWith("followed up"));
      const [first, second] = pair(apps);

      const paused = await execute(first, DeskStart, MESSAGE, EXECUTION);
      const resumed = await second.resume(answerOf(paused, APPROVE));

      const [asked, answered] = authorTokens(desk.requests);
      expect(resumed.output).toEqual({ text: "followed up" });
      expect(asked).toHaveLength(1);
      expect(answered).toEqual(asked);
      expect(asked).not.toEqual([tokenOf("user-id", AUTHOR, TEST_PSEUDONYM_KEY, {})]);
    },
  );

  instanceKeyed(
    "a recovered execution (its lease expired) keeps its tokens",
    async ({ apps, clock, mockModel }) => {
      const desk = mockModel(DeskAgent).thenReturn(
        callTool(SlowLookupTool, { author: AUTHOR }),
        replyWith(DeskNoteDto, { text: "found", author: AUTHOR }),
      );
      mockModel(FollowUpAgent).thenReturn(replyWith("followed up"));
      const [first, second] = pair(apps);
      await first.ready();
      await second.ready();
      const held = new Promise<void>((resolve) => {
        levers.holdStarted = resolve;
      });
      const dying = execute(first, DeskStart, MESSAGE, EXECUTION);
      dying.catch(() => undefined);
      await held;

      kill("instance-1");
      await clock.advance(seconds(31));
      const recovered = await ends(2); // the child, then the root

      await expect(dying).rejects.toBeInstanceOf(ExecutionLeaseLostError);
      const [asked, answered] = authorTokens(desk.requests);
      expect(recovered.map((end) => end.finish)).toEqual([
        "follow-up-workflow-finish",
        "desk-workflow-finish",
      ]);
      expect(asked).toHaveLength(1);
      expect(answered).toEqual(asked);
    },
  );

  instanceKeyed(
    "two executions give one value two tokens: each has its own key, in its checkpoint",
    async ({ apps, mockModel }) => {
      const turns = [
        callTool(LookupTool, { author: AUTHOR }),
        replyWith(DeskNoteDto, { text: "found", author: AUTHOR }),
      ] as const;
      const desk = mockModel(DeskAgent).thenReturn(...turns, ...turns);
      mockModel(FollowUpAgent).thenReturn(replyWith("one"), replyWith("two"));
      const [first, second] = pair(apps);

      await second.resume(answerOf(await execute(first, DeskStart, MESSAGE, EXECUTION), APPROVE));
      await second.resume(answerOf(await execute(first, DeskStart, MESSAGE, EXECUTION), APPROVE));

      const [one, , two] = authorTokens(desk.requests);
      expect(one).toHaveLength(1);
      expect(two).toHaveLength(1);
      expect(two).not.toEqual(one);
      const keys = keysSaved().filter((key) => key !== null);
      expect(keys).toHaveLength(2);
      for (const key of keys) expect(key).toMatch(/^[0-9a-f]{64}$/);
    },
  );
});

describe("#334 AC2: a child workflow makes its tokens with its root's key", () => {
  instanceKeyed(
    "a child's model sees the parent's token after a failover",
    async ({ apps, mockModel }) => {
      const desk = mockModel(DeskAgent).thenReturn(
        callTool(LookupTool, { author: AUTHOR }),
        replyWith(DeskNoteDto, { text: "found", author: AUTHOR }),
      );
      const followUp = mockModel(FollowUpAgent).thenReturn(replyWith("followed up"));
      const [first, second] = pair(apps);

      const paused = await execute(first, DeskStart, MESSAGE, EXECUTION);
      await second.resume(answerOf(paused, APPROVE));

      const [asked] = authorTokens(desk.requests);
      // the child's token is its note's author field: the same value under the root's key, whatever the label
      const child = followUp.requests.map((request) => tokensIn(requestText(request), "author"));
      expect(asked).toHaveLength(1);
      expect(child[0]?.map((token) => token.replace("<author:", "<user-id:"))).toEqual(asked);
    },
  );
});

describe("#334: the application's key (here the test's) changes nothing", () => {
  testKeyed(
    "testWith's tokens are the fixed test key's, and no key is checkpointed",
    async ({ app, mockModel }) => {
      const desk = mockModel(DeskAgent).thenReturn(
        callTool(LookupTool, { author: AUTHOR }),
        replyWith(DeskNoteDto, { text: "found", author: AUTHOR }),
      );
      mockModel(FollowUpAgent).thenReturn(replyWith("followed up"));

      await app.resume(answerOf(await execute(app, DeskStart, MESSAGE, EXECUTION), APPROVE));

      const fixed = [tokenOf("user-id", AUTHOR, TEST_PSEUDONYM_KEY, {})];
      expect(authorTokens(desk.requests)).toEqual([fixed, fixed]);
      expect(keysSaved()).toEqual([null]);
    },
  );
});

describe("#334: the key's seams", () => {
  const set = new PiiPolicySet([], "instance-key");

  it("a checkpoint without a key (null, or a task without one) keeps the set's key", () => {
    expect(set.withFieldKey(null)).toBe(set);
    expect(set.withFieldKey(undefined)).toBe(set);
    expect(set.withFieldKey("execution-key").fieldKey).toBe("execution-key");
  });

  it("a trace never shows the execution's key", async () => {
    const mask = observabilityMaskOf(set);
    const shown = await mask.traceData({ piiKey: "a".repeat(64), nested: { piiKey: null } });
    expect(shown).toEqual({ piiKey: "***", nested: { piiKey: null } });
  });
});
