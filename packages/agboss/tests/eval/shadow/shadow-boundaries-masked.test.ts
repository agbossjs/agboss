/**
 * #1683 AC2 — the frozen boundaries read a call in the masked domain: a tool's, an action's (field by field) and a typed
 * A2A agent's `execute` give the cassette the shape of their input (`sensitive` fields through the field mask), and a
 * frozen transcriber answers a kept transcription of the file's digest, by its own class and (a model one) its model.
 */
import { describe, expect, it } from "vitest";
import { A2AAgent } from "../../../src/a2a/a2a-decorator.js";
import { A2AClient } from "../../../src/a2a/client/a2a-client.js";
import { Text } from "../../../src/dto/index.js";
import { Action, Tool } from "../../../src/index.js";
import { PiiAction } from "../../../src/pii/actions.js";
import {
  FileTranscriber,
  ModelFileTranscriber,
  type TranscribeOptions,
  type TranscriptionResult,
} from "../../../src/files/file-transcriber.js";
import type { FileContent } from "../../../src/files/file-bytes.js";
import type { ModelBinding } from "../../../src/llm/registry.js";
import { ShadowBoundaryError } from "../../../src/eval/shadow/shadow-boundary-error.js";
import { freezeBoundaries } from "../../../src/eval/shadow/shadow-boundaries.js";
import { ShadowCassette, type ShadowCall } from "../../../src/eval/shadow/shadow-cassette.js";
import { ShadowTranscripts } from "../../../src/eval/shadow/shadow-files.js";
import { ShadowBoundary } from "../../../src/eval/shadow/shadow-kinds.js";
import { inShadowScope, type ShadowScope } from "../../../src/eval/shadow/shadow-scope.js";
import { ShadowTripwire } from "../../../src/eval/shadow/shadow-tripwire.js";
import { seconds, usd } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { ShadowDeskWorkflowStart, ShadowThreadMemory } from "./fixtures/shadow.application.js";
import { PeerBillingAgent } from "../../config/fixtures/peers-app/peers.application.js";

class AuthorDto {
  @Text({ prompt: "the author", sensitive: PiiAction.mask() })
  author!: string;

  @Text({ prompt: "the order" })
  order!: string;
}

class ReplyDto {
  @Text({ prompt: "the reply" })
  reply!: string;
}

@Tool({
  name: "author-tool",
  description: "Writes to an author",
  effect: "read-only",
  input: AuthorDto,
  output: ReplyDto,
})
class AuthorTool {
  execute(): Promise<ReplyDto> {
    return Promise.resolve({ reply: "live" });
  }
}

@Action({
  timeout: seconds(30),
  name: "author-action",
  description: "Writes to an author",
  effect: "at-least-once",
  reason: "a test double",
  input: { note: AuthorDto, plain: ReplyDto },
  output: ReplyDto,
})
class AuthorAction {
  execute(): Promise<ReplyDto> {
    return Promise.resolve({ reply: "live" });
  }
}

@Action({
  timeout: seconds(30),
  name: "bare-action",
  description: "Takes nothing",
  effect: "at-least-once",
  reason: "a test double",
  output: ReplyDto,
})
class BareAction {
  execute(): Promise<ReplyDto> {
    return Promise.resolve({ reply: "live" });
  }
}

@A2AAgent({
  name: "typed-a2a-agent",
  url: "https://typed.example",
  input: AuthorDto,
  output: ReplyDto,
  costPerCall: usd(0),
})
class TypedPeer extends A2AClient<AuthorDto, ReplyDto> {}

type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>;
const instanceOf = (cls: abstract new (...args: never[]) => unknown): Methods =>
  Object.create(cls.prototype as object) as Methods;

const returns = (value: string) => ({ kind: "returns", value }) as const;
const keptCall = (boundary: ShadowBoundary, name: string, input: unknown, value: string) =>
  ({ boundary, name, input, hasInput: true, answer: returns(value) }) satisfies ShadowCall;

/** A scope whose cassette reads in the masked domain: no text mask, `fieldKey` for every token. */
const scopeOf = (calls: readonly ShadowCall[], transcripts?: ShadowTranscripts): ShadowScope => {
  const tripwire = new ShadowTripwire();
  return {
    cassette: new ShadowCassette(calls, tripwire, { fieldKey: "replay-key" }),
    tripwire,
    ...(transcripts === undefined ? {} : { transcripts }),
  };
};

describe("#1683 AC2: a frozen tool reads its call by its input DTO", () => {
  it("AC2: the kept author's surrogate and the live one are one call; another order is a miss", async () => {
    const tool = instanceOf(AuthorTool);
    freezeBoundaries(tool);
    const scope = scopeOf([
      keptCall(
        ShadowBoundary.Tool,
        "author-tool",
        { author: "syn-author-2", order: "7" },
        "answered",
      ),
    ]);

    await inShadowScope(scope, async () => {
      await expect(tool.execute?.({ author: "syn-author-1", order: "8" })).rejects.toThrow(
        ShadowBoundaryError,
      );
      await expect(tool.execute?.({ author: "syn-author-1", order: "7" })).resolves.toBe(
        "answered",
      );
    });
  });
});

describe("#1683 AC2: a frozen action reads its call field by field", () => {
  it("AC2: a field of a DTO shape goes through the mask, a field of no shape and a plain one decide as they are", async () => {
    const action = instanceOf(AuthorAction);
    freezeBoundaries(action);
    const kept = {
      note: { author: "syn-author-2", order: "7" },
      plain: { reply: "same" },
      loose: "x",
    };
    const scope = scopeOf([keptCall(ShadowBoundary.Action, "author-action", kept, "done")]);

    await inShadowScope(scope, async () => {
      await expect(action.execute?.({ ...kept, loose: "y" })).rejects.toThrow(ShadowBoundaryError);
      await expect(action.execute?.({ ...kept, plain: { reply: "other" } })).rejects.toThrow(
        ShadowBoundaryError,
      );
      await expect(
        action.execute?.({ ...kept, note: { author: "syn-author-1", order: "7" } }),
      ).resolves.toBe("done");
    });
  });

  it("AC2: a name that is on Object's prototype is a field of no shape", async () => {
    const action = instanceOf(AuthorAction);
    freezeBoundaries(action);
    const kept = { constructor: "kept", note: { author: "a", order: "1" }, plain: { reply: "r" } };
    const scope = scopeOf([keptCall(ShadowBoundary.Action, "author-action", kept, "done")]);

    await inShadowScope(scope, async () => {
      await expect(action.execute?.(JSON.parse(JSON.stringify(kept)))).resolves.toBe("done");
    });
  });

  it("AC2: a text input is not read as a map of its characters", async () => {
    const action = instanceOf(AuthorAction);
    freezeBoundaries(action);
    const scope = scopeOf([keptCall(ShadowBoundary.Action, "author-action", "ab", "text")]);

    await inShadowScope(scope, async () => {
      await expect(action.execute?.({ "0": "a", "1": "b" })).rejects.toThrow(ShadowBoundaryError);
      await expect(action.execute?.("ab")).resolves.toBe("text");
    });
  });

  it("AC2: an input that is not an object is read as it is", async () => {
    const action = instanceOf(AuthorAction);
    freezeBoundaries(action);
    const scope = scopeOf([
      keptCall(ShadowBoundary.Action, "author-action", "raw", "text"),
      keptCall(ShadowBoundary.Action, "author-action", null, "nothing"),
    ]);

    await inShadowScope(scope, async () => {
      await expect(action.execute?.("raw")).resolves.toBe("text");
      await expect(action.execute?.(null)).resolves.toBe("nothing");
    });
  });

  it("AC2: an action that declares no input is read as it is", async () => {
    const action = instanceOf(BareAction);
    freezeBoundaries(action);
    const scope = scopeOf([keptCall(ShadowBoundary.Action, "bare-action", { a: 1 }, "bare")]);

    await inShadowScope(scope, async () => {
      await expect(action.execute?.({ a: 1 })).resolves.toBe("bare");
    });
  });
});

describe("#1683 AC2: a frozen A2A agent reads an execute by its input DTO when it has one", () => {
  it("AC2: a typed agent: the surrogate of the author does not matter, the order does", async () => {
    const agent = instanceOf(TypedPeer);
    freezeBoundaries(agent);
    const scope = scopeOf([
      keptCall(
        ShadowBoundary.A2A,
        "typed-a2a-agent.execute",
        { author: "syn-author-2", order: "7" },
        "typed",
      ),
    ]);

    await inShadowScope(scope, async () => {
      await expect(agent.execute?.({ author: "syn-author-1", order: "8" })).rejects.toThrow(
        ShadowBoundaryError,
      );
      await expect(agent.execute?.({ author: "syn-author-1", order: "7" })).resolves.toBe("typed");
    });
  });

  it("AC2: an agent of no DTO: its arguments are read as they are", async () => {
    const agent = instanceOf(PeerBillingAgent);
    freezeBoundaries(agent);
    const scope = scopeOf([
      keptCall(ShadowBoundary.A2A, "peer-billing.execute", { q: 1 }, "untyped"),
    ]);

    await inShadowScope(scope, async () => {
      await expect(agent.execute?.({ q: 2 })).rejects.toThrow(ShadowBoundaryError);
      await expect(agent.execute?.({ q: 1 })).resolves.toBe("untyped");
    });
  });
});

describe("#1683: a class that is no boundary is left as it is", () => {
  it("a workflow's start and a memory get no replaced method", () => {
    for (const cls of [ShadowDeskWorkflowStart, ShadowThreadMemory]) {
      const instance = instanceOf(cls);

      freezeBoundaries(instance);

      expect(Object.getOwnPropertyNames(instance)).toEqual([]);
    }
  });
});

const FILE: FileContent = {
  mediaType: "image/png",
  bytes: Uint8Array.from([1, 2, 3]),
  sha256: "ab".repeat(32),
};
const options = asFixture<TranscribeOptions>({});

class OwnTranscriber extends FileTranscriber {
  calls = 0;
  transcribe(_file: FileContent, _options: TranscribeOptions): Promise<TranscriptionResult> {
    this.calls += 1;
    return Promise.resolve({ text: "live" });
  }
}

class OwnModelTranscriber extends ModelFileTranscriber {
  calls = 0;
  override transcribeWith(
    _binding: ModelBinding,
    _file: FileContent,
    _options: TranscribeOptions,
  ): Promise<TranscriptionResult> {
    this.calls += 1;
    return Promise.resolve({ text: "live-with" });
  }
}

const binding = (model: string): ModelBinding => asFixture<ModelBinding>({ settings: { model } });

describe("#1683 AC1: a frozen transcriber answers a kept transcription of its file", () => {
  it("AC1: outside every replay, and in one that kept none, the live transcriber answers", async () => {
    const transcriber = new OwnTranscriber();
    freezeBoundaries(transcriber);

    await expect(transcriber.transcribe(FILE, options)).resolves.toEqual({ text: "live" });
    await inShadowScope(scopeOf([]), async () => {
      await expect(transcriber.transcribe(FILE, options)).resolves.toEqual({ text: "live" });
    });
    expect(transcriber.calls).toBe(2);
  });

  it("AC1: a kept text of the file's digest by the transcriber's own class is served, never transcribed", async () => {
    const transcriber = new OwnTranscriber();
    freezeBoundaries(transcriber);
    const transcripts = new ShadowTranscripts({
      [`${FILE.sha256}:AnotherTranscriber:`]: "another transcriber's",
      [`${FILE.sha256}:OwnTranscriber:`]: "kept text",
      [`${"cd".repeat(32)}:OwnTranscriber:`]: "another file's",
    });

    await inShadowScope(scopeOf([], transcripts), async () => {
      await expect(transcriber.transcribe(FILE, options)).resolves.toEqual({ text: "kept text" });
      await expect(
        transcriber.transcribe({ ...FILE, sha256: "ef".repeat(32) }, options),
      ).resolves.toEqual({ text: "live" });
    });
    expect(transcriber.calls).toBe(1);
  });

  it("AC1: a model transcriber is asked by its class and its model: another model's text is not served", async () => {
    const transcriber = new OwnModelTranscriber();
    freezeBoundaries(transcriber);
    const transcripts = new ShadowTranscripts({
      [`${FILE.sha256}:OwnModelTranscriber:local/vision:inherited:`]: "vision text",
    });

    await inShadowScope(scopeOf([], transcripts), async () => {
      await expect(
        transcriber.transcribeWith(binding("local/vision"), FILE, options),
      ).resolves.toEqual({ text: "vision text" });
      await expect(
        transcriber.transcribeWith(binding("local/other"), FILE, options),
      ).resolves.toEqual({ text: "live-with" });
    });
    await expect(
      transcriber.transcribeWith(binding("local/vision"), FILE, options),
    ).resolves.toEqual({ text: "live-with" });
    expect(transcriber.calls).toBe(2);
  });
});
