import type { McpConnect } from "../../app/app-deps.js";
import { ChannelOutcome } from "../../channels/channel-outcome.js";
import type { DtoClass } from "../../dto/types.js";
import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import { nameOf } from "../../components/name-of.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { ToolRefusal } from "../../tools/index.js";
import { maskedDtoValue } from "../../dto/redact.js";
import { FileDto } from "../../dto/standard/file.js";
import { maskedShapeValue, type ShapeOf } from "../../pii/field-masks.js";
import { FileTranscriber, ModelFileTranscriber } from "../../files/file-transcriber.js";
import type { FileContent } from "../../files/file-bytes.js";
import type { ModelBinding } from "../../llm/registry.js";
import { isFieldMap } from "../../flow/decorators/declaration.js";
import { MCP_SEPARATOR } from "./shadow-calls.js";
import { ShadowBoundaryError } from "./shadow-boundary-error.js";
import type { ShadowAnswer, ShadowInputShape } from "./shadow-cassette.js";
import { ShadowBoundary } from "./shadow-kinds.js";
import { currentShadowScope } from "./shadow-scope.js";

/**
 * The frozen boundaries of a shadow replay (#1477), put on every instance the container creates (its `onCreate`): a
 * `@Tool`'s `execute`, an `@Action`'s `execute`, a `@Rag`'s `retrieve`, an `@McpServer`'s `call` and every MCP facade's
 * caller answer from the replay's cassette, and so does each call of an `@A2AAgent` (#1586); a knowledge base's index
 * writes, an A2A agent's file download and anything a channel would deliver never leave the process — a channel's `send` and `poll` await a reply (the replay answers each pause with its
 * kept decision), its notices do nothing. The class is still created — its `deps`, its pipeline run on the answer — but
 * the call that leaves the process is never made. Each call is answered for the replay whose scope it runs in.
 */

/** The answer of a call, or the refusal outside any replay (a boundary may not run unscoped). */
function answered(
  boundary: ShadowBoundary,
  name: string,
  input: unknown,
  shape?: ShadowInputShape,
): Promise<unknown> {
  const scope = currentShadowScope();
  if (scope === undefined)
    return Promise.reject(new ShadowBoundaryError({ miss: { boundary, name } }));
  try {
    return settled(scope.cassette.take(boundary, name, input, shape));
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

function settled(answer: ShadowAnswer): Promise<unknown> {
  if (answer.kind === "returns") return Promise.resolve(answer.value);
  if (answer.kind === "refuses") return Promise.resolve(ToolRefusal.of({ reason: answer.reason }));
  return Promise.reject(new Error(`the kept call failed (${answer.code})`));
}

/** A call that must never leave the process during a replay: a leak of its replay, refused. */
function refused(boundary: ShadowBoundary, name: string): Promise<never> {
  const scope = currentShadowScope();
  const error =
    scope === undefined
      ? new ShadowBoundaryError({ miss: { boundary, name } })
      : scope.tripwire.trip({ boundary, name });
  return Promise.reject(error);
}

const replace = (instance: object, method: string, value: unknown): void => {
  Object.defineProperty(instance, method, { value, configurable: true });
};

const CHANNEL_NOTICES = [
  "onPauseClosed",
  "onPauseAnswerNotTaken",
  "onPauseTimeoutChanged",
  "onPauseExpiring",
  "onPauseReassigned",
  "onPauseJoinFailed",
] as const;

function patchChannel(instance: object): void {
  replace(instance, "send", () => Promise.resolve(ChannelOutcome.awaitReply()));
  replace(instance, "poll", () => Promise.resolve(ChannelOutcome.awaitReply()));
  for (const notice of CHANNEL_NOTICES) replace(instance, notice, () => Promise.resolve());
}

/** A knowledge base's writes, replaced only where the class has them (their presence is read by the framework). */
const RAG_WRITES = ["index", "deleteScope"] as const;

type Patch = (instance: object, name: string) => void;

const patchRag: Patch = (instance, name) => {
  replace(instance, "retrieve", (query: unknown) => answered(ShadowBoundary.Rag, name, query));
  for (const write of RAG_WRITES)
    if (typeof Reflect.get(instance, write) === "function")
      replace(instance, write, () => refused(ShadowBoundary.Rag, name));
};

/** What each call of an `@A2AAgent` is answered by: the kept answer of `<agent>.<operation>` for its arguments (#1586). */
const patchA2A: Patch = (instance, name) => {
  const meta = componentOf(instance.constructor as Class);
  const executeShape =
    meta?.kind === "a2a-agent" && meta.meta.input !== undefined
      ? dtoShape(meta.meta.input)
      : undefined;
  const answer = (operation: string, input: unknown, shape?: ShadowInputShape): Promise<unknown> =>
    answered(ShadowBoundary.A2A, `${name}.${operation}`, input, shape);
  replace(instance, "execute", (input: unknown) => answer("execute", input, executeShape));
  replace(instance, "send", (message: unknown) => answer("send", message));
  replace(instance, "reply", (taskId: unknown, reply: unknown) =>
    answer("reply", { taskId, answer: reply }),
  );
  replace(instance, "getTask", (taskId: unknown) => answer("getTask", { taskId }));
  replace(instance, "cancel", (taskId: unknown) => answer("cancel", { taskId }));
  replace(instance, "agentCard", () => answer("agentCard", {}));
  // a file's bytes come from the replay's world, never from the agent's server
  replace(instance, "downloadFile", () => refused(ShadowBoundary.A2A, `${name}.downloadFile`));
};

/** How each kind of component that leaves the process is frozen, by its decorator's kind. */
const PATCHES: Readonly<Record<string, Patch>> = {
  tool: (instance, name) => {
    const dto = componentOf(instance.constructor as Class);
    const shape = dto?.kind === "tool" ? dtoShape(dto.meta.input) : undefined;
    replace(instance, "execute", (input: unknown) =>
      answered(ShadowBoundary.Tool, name, input, shape),
    );
  },
  rag: patchRag,
  "mcp-server": (instance, name) => {
    replace(instance, "call", (tool: string, args: unknown) =>
      answered(ShadowBoundary.Mcp, `${name}${MCP_SEPARATOR}${tool}`, args),
    );
  },
  "a2a-agent": patchA2A,
  channel: (instance) => {
    patchChannel(instance);
  },
};

/** An action's input: a map of fields, each of its shape; the `sensitive` ones of each go through the mask. */
function actionShapeOf(cls: Class): ShadowInputShape | undefined {
  const declaration = declarationOf(cls);
  const fields: unknown =
    declaration === undefined ? undefined : Reflect.get(declaration.options as object, "input");
  if (typeof fields !== "object" || fields === null || !isFieldMap(fields as never))
    return undefined;
  const shapes = fields as Readonly<Record<string, ShapeOf>>;
  return (input, mask) =>
    typeof input !== "object" || input === null
      ? input
      : Object.fromEntries(
          Object.entries(input).map(([field, value]) => {
            const shape = Object.hasOwn(shapes, field) ? shapes[field] : undefined;
            return [field, shape === undefined ? value : maskedShapeValue(shape, value, mask)];
          }),
        );
}

const patchAction = (cls: Class): Patch => {
  const shape = actionShapeOf(cls);
  return (instance, name) => {
    replace(instance, "execute", (input: unknown) =>
      answered(ShadowBoundary.Action, name, input, shape),
    );
  };
};

/** A tool's input as its DTO shows it: `sensitive` fields through the mask, a file's bytes left as they are. */
const dtoShape =
  (dto: DtoClass): ShadowInputShape =>
  (input, mask) =>
    maskedDtoValue(dto, input, mask, FileDto);

/** The kept transcription of a file for a frozen transcriber; the live transcriber's own answer when none was kept. */
function patchTranscriber(instance: FileTranscriber): void {
  const kept = (file: FileContent, transcriber: string): { readonly text: string } | undefined => {
    const text = currentShadowScope()?.transcripts?.find(file.sha256, transcriber);
    return text === undefined ? undefined : { text };
  };
  const live = instance.transcribe.bind(instance);
  replace(instance, "transcribe", (file: FileContent, options: never) => {
    const hit = kept(file, `${instance.constructor.name}:`);
    return hit === undefined ? live(file, options) : Promise.resolve(hit);
  });
  if (instance instanceof ModelFileTranscriber) {
    const liveWith = instance.transcribeWith.bind(instance);
    replace(
      instance,
      "transcribeWith",
      (binding: ModelBinding, file: FileContent, options: never) => {
        const hit = kept(file, `${instance.constructor.name}:${binding.settings.model}:`);
        return hit === undefined ? liveWith(binding, file, options) : Promise.resolve(hit);
      },
    );
  }
}

/** The patch of a class: by its component kind, an action by its flow declaration; none for anything else. */
function patchOf(cls: Class): Patch | undefined {
  const kind = componentOf(cls)?.kind;
  if (kind !== undefined) return Object.hasOwn(PATCHES, kind) ? PATCHES[kind] : undefined;
  return declarationOf(cls)?.kind === ComponentKind.Action ? patchAction(cls) : undefined;
}

/** The container's `onCreate` of a replay's build: every instance gets its frozen boundary. */
export function freezeBoundaries(instance: unknown): void {
  if (typeof instance !== "object" || instance === null) return;
  if (instance instanceof FileTranscriber) patchTranscriber(instance);
  const cls: unknown = instance.constructor;
  // an object of no class (`Object.create(null)`) has no component: nothing is patched
  const patch = patchOf(cls as Class);
  patch?.(instance, nameOf(cls as Class));
}

/** How a replay's build connects its MCP servers: never — every facade's caller answers from the cassette. */
export const frozenMcpConnect: McpConnect = (bundle) => {
  for (const handle of bundle.mcpServers)
    handle.bind((tool, args) => {
      const name = `${handle.name}${MCP_SEPARATOR}${tool}`;
      return answered(ShadowBoundary.Mcp, name, args).then((value) => ({
        structuredContent: value,
        content: [],
      }));
    });
  return Promise.resolve({
    close: () => {
      for (const handle of bundle.mcpServers) handle.bind(undefined);
      return Promise.resolve();
    },
  });
};
