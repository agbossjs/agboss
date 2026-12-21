/** #1703 audit: media is recorded at each send, per provider and model, and kept when the call fails. */
import { describe, expect, it } from "vitest";
import type { MediaSentRecord } from "../../src/flow/runtime/step-records.js";
import { decideDownChain } from "../../src/llm/decisions-failover.js";
import { sentAndRecorded } from "../../src/llm/media-audit.js";
import {
  CircuitBreakerPolicy,
  DecisionsDriver,
  ModelCost,
  ModelProvider,
} from "../../src/models/index.js";
import { modelProviderOf } from "../../src/models/model-provider.decorator.js";
import { minutes, seconds } from "../../src/units/index.js";

const common = {
  timeout: seconds(5),
  cost: ModelCost.fromResponse(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 3,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
};

@ModelProvider({
  ...common,
  name: "backup-audit",
  driver: DecisionsDriver({ baseUrl: "http://backup.test/v1" }),
  model: "backup/decide",
})
class Backup {}

@ModelProvider({
  ...common,
  name: "primary-audit",
  driver: DecisionsDriver({ baseUrl: "http://primary.test/v1" }),
  model: "primary/decide",
  fallback: { provider: Backup },
})
class Primary {}

const request = { model: "primary/decide", state: "s", questions: {} };
const registered = (cls: typeof Primary | typeof Backup) =>
  ({ type: cls, options: modelProviderOf(cls) }) as never;

/** A chain whose primary fails with `primaryError` and whose backup answers. */
const chain = (primaryError: Error | undefined) =>
  decideDownChain(registered(Primary), request, {
    registeredFor: () => registered(Backup),
    decideOn: (provider) =>
      provider.options.name === "primary-audit" && primaryError !== undefined
        ? Promise.reject(primaryError)
        : Promise.resolve({ answered: provider.options.name }),
  });

const failing503 = Object.assign(new Error("down"), { status: 503 });

describe("#1703 audit: sentAndRecorded", () => {
  it("one record per hop, each under the provider and model that was sent the bytes", async () => {
    const record: MediaSentRecord[] = [];

    await sentAndRecorded(["audio/wav", "video/mp4"], "primary/decide", "judge:j", record, () =>
      chain(failing503),
    );

    expect(record).toEqual([
      {
        mediaType: "audio/wav",
        provider: "primary-audit",
        model: "primary/decide",
        caller: "judge:j",
      },
      {
        mediaType: "video/mp4",
        provider: "primary-audit",
        model: "primary/decide",
        caller: "judge:j",
      },
      {
        mediaType: "audio/wav",
        provider: "backup-audit",
        model: "backup/decide",
        caller: "judge:j",
      },
      {
        mediaType: "video/mp4",
        provider: "backup-audit",
        model: "backup/decide",
        caller: "judge:j",
      },
    ]);
  });

  it("an answering primary is one hop; the call's own record is replaced, not doubled", async () => {
    const record: MediaSentRecord[] = [];

    await sentAndRecorded(["audio/wav"], "primary/decide", "judge:j", record, () =>
      chain(undefined),
    );

    expect(record).toEqual([
      {
        mediaType: "audio/wav",
        provider: "primary-audit",
        model: "primary/decide",
        caller: "judge:j",
      },
    ]);
  });

  it("a call that fails after the send keeps its record, and the failure is the caller's", async () => {
    const record: MediaSentRecord[] = [];
    const refused = new Error("refused");

    await expect(
      sentAndRecorded(["application/pdf"], "primary/decide", "judge:j", record, () =>
        chain(refused),
      ),
    ).rejects.toBe(refused);

    expect(record).toEqual([
      {
        mediaType: "application/pdf",
        provider: "primary-audit",
        model: "primary/decide",
        caller: "judge:j",
      },
    ]);
  });

  it("a call through no provider chain is recorded under its own model; no media, no record", async () => {
    const record: MediaSentRecord[] = [];

    await sentAndRecorded(["video/mp4"], "m", "judge:j", record, () => Promise.resolve(1));
    await sentAndRecorded([], "m", "judge:j", record, () => Promise.resolve(1));

    expect(record).toEqual([{ mediaType: "video/mp4", model: "m", caller: "judge:j" }]);
  });
});
