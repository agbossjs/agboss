import { expect } from "vitest";
import { ChannelOutcomeKind } from "../../channels/channel-outcome.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import {
  answerBy,
  type ChannelTransportCase,
  type TransportCase,
} from "./channel-transport-case.js";
import { NOTICE_CASES } from "./channel-transport-notice.cases.js";
import {
  TRANSPORT_PAUSE,
  TRANSPORT_TENANT,
  TransportDelivery,
  TransportUser,
  type TransportWebhookRequest,
} from "./channel-transport-data.js";

export type { ChannelTransportCase, TransportCase } from "./channel-transport-case.js";

/**
 * The cases of `channelTransportContract` (#1520): what every official channel transport keeps, whatever its vendor — a
 * webhook that refuses a forged or replayed request and answers a pause once, as the person its vendor verified; the same
 * answer read with no inbound port; a person the target refuses refused; each lifecycle notice applied once per delivery;
 * a replacing send that takes the old message's buttons off.
 */

/** What a resume the application recorded must carry: the pause, its tenant, the verified actor. */
function expectAnsweredBy(one: TransportCase, user: TransportUser): void {
  const [recorded, ...more] = one.app.seen;
  expect(more, "the transport resumed the pause more than once").toStrictEqual([]);
  expect(recorded?.isRecorded, "the resume was refused").toBe(true);
  expect(recorded?.request.pauseId).toBe(TRANSPORT_PAUSE);
  expect(recorded?.options).toMatchObject({
    tenantId: TRANSPORT_TENANT,
    actor: one.harness.actorOf(user),
  });
}

const isClientError = (status: number): boolean => status >= 400 && status < 500;

/** The request with the secret header taken off (`undefined`) or set to `value`; its other headers and its body kept. */
function withSecretHeader(
  request: TransportWebhookRequest,
  header: string,
  value: string | undefined,
): TransportWebhookRequest {
  const key = Object.keys(request.headers).find(
    (one) => one.toLowerCase() === header.toLowerCase(),
  );
  if (key === undefined)
    throw new TypeError(`the harness's webhookRequest carries no ${header} header`);
  const others = Object.entries(request.headers).filter(([name]) => name !== key);
  return {
    ...request,
    headers: Object.fromEntries(value === undefined ? others : [...others, [key, value]]),
  };
}

/** A body no parser reads: a request refused for its secret is refused before this is. */
const UNREADABLE_BODY = '{"not": json';

/** A webhook with a shared-secret header, the header missing or wrong: 401 before the body is read, never resumed. */
const refusedBySecret = (what: string, value: string | undefined): ChannelTransportCase => ({
  name: `a request with the shared-secret header ${what} is refused with 401 before its body is read and nothing is resumed`,
  skipWhen: ({ secretHeader }) =>
    secretHeader === undefined
      ? "the webhook is authenticated by a signature over its body (the tampered-request case)"
      : undefined,
  run: async ({ harness, app, target }: TransportCase): Promise<void> => {
    const header = target.secretHeader ?? "";
    const valid = await harness.webhookRequest(answerBy(TransportUser.Authorized));
    const request = withSecretHeader(valid, header, value);
    expect(await harness.handle(request)).toBe(401);
    // the body is not read first: an unreadable one is refused for the secret (401), not for being unreadable (400)
    expect(await harness.handle({ ...request, body: UNREADABLE_BODY })).toBe(401);
    expect(app.seen).toStrictEqual([]);
  },
});

/** An answer that arrives off the pause's card: never resumed, and never a 5xx (the vendor would redeliver it). */
const isRefusedOffCard = (status: number): boolean => status < 500;

export const CHANNEL_TRANSPORT_CASES: readonly ChannelTransportCase[] = [
  {
    name: "a tampered request is refused with 401 and nothing is resumed",
    skipWhen: ({ secretHeader }) =>
      secretHeader === undefined
        ? undefined
        : "the webhook is authenticated by a shared-secret header (the secret-header cases)",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      const status = await harness.handle({ ...signed, body: `${signed.body} ` });
      expect(status).toBe(401);
      expect(app.seen).toStrictEqual([]);
    },
  },
  refusedBySecret("missing", undefined),
  refusedBySecret("wrong", "not-the-secret"),
  {
    name: "a replayed request is refused: past the replay window with 401 on the application's clock, never resumed twice",
    run: async ({ harness, app, clock, target }: TransportCase): Promise<void> => {
      const signed = await harness.webhookRequest(answerBy(TransportUser.Authorized));
      if (target.replayWindow === undefined) {
        // a vendor that stamps no time: its redelivery is refused by its delivery id
        await harness.handle(signed);
        await harness.handle(signed);
        expectAnsweredBy({ harness, app, clock, target }, TransportUser.Authorized);
        return;
      }
      await clock.advance((target.replayWindow + seconds(1)) as Milliseconds);
      expect(await harness.handle(signed)).toBe(401);
      expect(app.seen).toStrictEqual([]);
    },
  },
  {
    name: "a valid webhook answer finds the pause's tenant by its id and resumes it once, as the verified actor",
    run: async (one: TransportCase): Promise<void> => {
      const signed = await one.harness.webhookRequest(answerBy(TransportUser.Authorized));
      const status = await one.harness.handle(signed);
      await one.harness.handle(signed);
      expect(status).toBeGreaterThanOrEqual(200);
      expect(status).toBeLessThan(300);
      expectAnsweredBy(one, TransportUser.Authorized);
      expect(one.app.queries.some((query) => query?.pauseId === TRANSPORT_PAUSE)).toBe(true);
    },
  },
  {
    name: "an answer of a person the target refuses is refused (a 4xx, never a 5xx) and nothing is recorded",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const signed = await harness.webhookRequest(answerBy(TransportUser.Unauthorized));
      const status = await harness.handle(signed);
      expect(isClientError(status), `status ${String(status)}`).toBe(true);
      expect(app.recorded).toStrictEqual([]);
    },
  },
  {
    name: "an answer delivered off the pause's card (its delivery ref is not the pause's externalRef) is refused and nothing is resumed",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const signed = await harness.webhookRequest(
        answerBy(TransportUser.Authorized, TransportDelivery.OffCard),
      );
      const status = await harness.handle(signed);
      expect(isRefusedOffCard(status), `status ${String(status)}`).toBe(true);
      expect(app.seen).toStrictEqual([]);
    },
  },
  {
    name: "NAT-free: an answer read with no inbound port reaches the application once, as the verified actor",
    run: async (one: TransportCase): Promise<void> => {
      const outcome = await one.harness.natFree(answerBy(TransportUser.Authorized));
      if (outcome === undefined) {
        expectAnsweredBy(one, TransportUser.Authorized);
        return;
      }
      expect([ChannelOutcomeKind.Decided, ChannelOutcomeKind.Replied]).toContain(outcome.kind);
      expect(Reflect.get(outcome, "actor")).toStrictEqual(
        one.harness.actorOf(TransportUser.Authorized),
      );
    },
  },
  {
    name: "NAT-free: the refused person's answer is refused by the application, or carried as that person for the core to refuse",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const outcome = await harness.natFree(answerBy(TransportUser.Unauthorized));
      expect(app.recorded).toStrictEqual([]);
      if (outcome !== undefined)
        expect(Reflect.get(outcome, "actor")).toStrictEqual(
          harness.actorOf(TransportUser.Unauthorized),
        );
    },
  },
  {
    name: "NAT-free: an answer delivered off the pause's card is not taken: nothing is resumed, nothing is decided",
    run: async ({ harness, app }: TransportCase): Promise<void> => {
      const outcome = await harness.natFree(
        answerBy(TransportUser.Authorized, TransportDelivery.OffCard),
      );
      expect(app.seen).toStrictEqual([]);
      if (outcome !== undefined)
        expect(outcome.kind, "the poll took an answer from another card").toBe(
          ChannelOutcomeKind.AwaitReply,
        );
    },
  },
  {
    name: "a send that replaces a pause (ask.replaces) waits for its reply and takes the old message's buttons off",
    run: async ({ harness }: TransportCase): Promise<void> => {
      const outcome = await harness.channel.send({
        pauseId: TRANSPORT_PAUSE,
        input: { amount: 10 },
        trail: [
          {
            action: "opened",
            at: new Date("2026-01-05T09:00:00.000Z"),
            target: "refund-tool-approval",
          },
        ],
        replaces: { pauseId: "fedcba9876543210fedcba9876543210" },
      });
      expect(Reflect.get(outcome as object, "kind")).toBe(ChannelOutcomeKind.AwaitReply);
      expect(harness.isReplaced("fedcba9876543210fedcba9876543210")).toBe(true);
    },
  },
  ...NOTICE_CASES,
];
