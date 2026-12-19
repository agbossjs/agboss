/**
 * #1703: a model guardrail's decision call that sends unmasked media under PII policies puts it on its
 * decision record, and keeps it when the call fails after the send. Redacted copies and the exempt
 * images are not counted; without policies there is no record.
 */
import { describe, expect, it, vi } from "vitest";
import { GuardrailSide } from "../../src/components/policy-decorators.js";
import { carriedRecordsOf } from "../../src/flow/runtime/carried-records.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { guardedFilesOf } from "../../src/files/guarded-files.js";
import { isRedactedPiece, markRedacted, type FilePiece } from "../../src/files/file-pieces.js";
import { bareRecordOf, ComponentKind } from "../../src/flow/runtime/records.js";
import { modelDecisionOf } from "../../src/guardrails/model-decision.js";
import type { GuardedFile, GuardedText } from "../../src/guardrails/guarded-text.js";
import { StoredGuardrailDecision } from "../../src/infrastructure/stored-record-parts.js";
import { kilobytes } from "../../src/units/index.js";
import { usageRecord } from "../helpers.js";

const B64 = "QUJD";
const room = kilobytes(64);
const audio: FilePiece = { kind: "audio", mediaType: "audio/wav", data: B64 };
const png: FilePiece = { kind: "image", mediaType: "image/png", data: B64 };

const fileOf = (pieces: readonly FilePiece[], isMasked = true): GuardedFile => ({
  ...(isMasked ? { isMasked: true } : {}),
  content: { mediaType: "audio/wav", bytes: new Uint8Array(1), sha256: "x" },
  pieces,
});

const checkedOf = (files: readonly GuardedFile[]): GuardedText => ({
  text: "t",
  side: GuardrailSide.Input,
  component: bareRecordOf("agent", ComponentKind.Agent),
  files,
});

function decisionOver(reply: "answer" | "fail") {
  const decide = vi.fn(() =>
    reply === "answer"
      ? Promise.resolve({
          answers: { "guardrail-question": { type: "boolean", probability: 0.1 } },
          usage: usageRecord("guardrail:g", 0),
        })
      : Promise.reject(new Error("provider down")),
  );
  const guardrail = { name: "g", prompt: "Is it bad?", threshold: 0.5, model: "gem" };
  const parts = {
    modelOf: () => ({ kind: "jev", model: "gem" }),
    deciderDeps: { gateway: { decide }, chatDefaults: {} },
  };
  return modelDecisionOf(guardrail as never, parts as never);
}

describe("#1703: the media a model guardrail sends is on its decision", () => {
  it("one record per unmasked media part: type, model and caller; the exempt png and a redacted copy are not", async () => {
    const redacted = markRedacted([{ kind: "file", mediaType: "application/pdf", data: B64 }]);

    const decided = await decisionOver("answer")(
      checkedOf([fileOf([png, audio, ...redacted])]),
      [],
    );

    expect(decided.media).toEqual([
      { mediaType: "audio/wav", model: "gem", caller: "guardrail:g" },
    ]);
  });

  it("no record without PII policies (files not read under a mask)", async () => {
    const decided = await decisionOver("answer")(checkedOf([fileOf([audio], false)]), []);

    expect(decided.media ?? []).toEqual([]);
  });

  it("a call that fails after the send fails closed and carries the record", async () => {
    const error = await decisionOver("fail")(checkedOf([fileOf([audio])]), []).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(StepError.Guardrail);
    const [record] = carriedRecordsOf(error).guardrailDecisions;
    // it blocked (fail closed) but gave no answer: a call failure with no invented probability
    expect(record).toMatchObject({
      isBlocked: true,
      isCallFailure: true,
      media: [{ mediaType: "audio/wav", model: "gem", caller: "guardrail:g" }],
    });
    expect(record).not.toHaveProperty("probability");
    expect(StoredGuardrailDecision.parse(JSON.parse(JSON.stringify(record)))).toEqual(record);
  });
});

describe("#1703: a redacted copy is told by the view, never by its heading", () => {
  const viewedOf = (heading: string, isRedacted?: true) => ({
    content: {
      mediaType: "audio/wav",
      filename: "a.wav",
      bytes: new Uint8Array([1, 2]),
      sha256: "x",
    },
    heading,
    ...(isRedacted === undefined ? {} : { isRedacted }),
  });

  it("an original whose name ends in ', redacted)' is still unmasked; a redacted view's parts are not", async () => {
    const guarded = await guardedFilesOf(
      [
        viewedOf("### doc (from start, file 1: memo, redacted), audio/wav, 2 B, original)"),
        viewedOf("### doc (from start, file 1: a.wav, audio/wav, 2 B, redacted)", true),
      ],
      room,
    );

    const [original, redactedCopy] = guarded.files;
    expect(original?.pieces.some((piece) => piece.kind === "audio" && isRedactedPiece(piece))).toBe(
      false,
    );
    expect(
      redactedCopy?.pieces.some((piece) => piece.kind === "audio" && isRedactedPiece(piece)),
    ).toBe(true);
  });
});
