import type { Class } from "../components/injection.js";
import { isFileDescriptor } from "../a2a/files/a2a-file-scrub.js";
import type { FileDto } from "../dto/standard/file.js";
import { currentFrame, rootFactsOf } from "../flow/context/frame.js";
import { systemClock, type Clock } from "../infrastructure/clock.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import { Ttl } from "../units/index.js";
import { ComponentOptions } from "../components/component-options.js";
import { assertInlineFits, assertOffloadable, offloadedInlineFiles } from "./inline-cap.js";
import type { StagedFiles } from "./staged-files.js";

/**
 * The inline cap at the places a payload enters an execution (#1316): the run's input, a pause's
 * answer, a tool's output. Each walks its value for descriptors, whatever DTO holds them, and brings
 * the inline bytes under the 64 KB / 256 KB caps: offloaded to the file store, owned by the root
 * execution, or — with no store listed — refused with `FileRefusal.InlineTooLarge`.
 */

/** How deep a value is walked; a value nested deeper than a DTO can be is not a payload. */
const MAX_DEPTH = 64;

/** The file descriptors a value holds at any depth, in order: DTO instances, lists and plain records. */
function* descriptorsIn(value: unknown, depth = 0): Generator<FileDto> {
  if (depth > MAX_DEPTH || typeof value !== "object" || value === null) return;
  if (isFileDescriptor(value)) {
    yield value;
    return;
  }
  const items: unknown[] = Array.isArray(value) ? value : Object.values(value);
  for (const item of items) yield* descriptorsIn(item, depth + 1);
}

const fileDescriptorsIn = (value: unknown): readonly FileDto[] => Array.from(descriptorsIn(value));

/** Whose payload it is: the tenant and the root execution its files belong to. */
export interface InlineSite {
  readonly tenantId: string;
  readonly ownerId: string;
}

/** What keeps a payload's inline bytes under the caps. */
export interface InlineFiles {
  /** Refuses at once when the store keeps nothing and the value is over a cap; writes nothing. */
  readonly check: (value: unknown) => void;
  /** Offloads what is over the caps, in place: the descriptors hold a `fileId` instead of `inline`. */
  readonly offload: (value: unknown, site: InlineSite) => Promise<void>;
  /** `offload` for a run that is new: one that fails leaves no file of the run behind. */
  readonly offloadNew: (value: unknown, site: InlineSite) => Promise<void>;
}

/** A workflow's `@FilePolicy.ttl` as an offloaded file's own: none for ever. */
function policyTtlOf(options: ComponentOptions, workflow: Class | undefined) {
  const { ttl } = options.workflowFileLimits(workflow);
  return ttl === Ttl.Forever ? undefined : ttl;
}

/** The caps over the application's file store (read when first needed), for payloads of `workflow`. */
export function inlineFilesOf(
  store: () => FileRepository,
  clock: Pick<Clock, "now">,
  workflow: Class | undefined,
  options: ComponentOptions,
): InlineFiles {
  const offload = (value: unknown, site: InlineSite) =>
    offloadedInlineFiles(fileDescriptorsIn(value), {
      store: store(),
      ...site,
      now: clock.now(),
      ttl: policyTtlOf(options, workflow),
    });
  return {
    offload,
    offloadNew: (value, site) =>
      offload(value, site).catch(async (error: unknown) => {
        await store().deleteByOwner(site);
        throw error;
      }),
    check: (value) => {
      assertInlineFits(fileDescriptorsIn(value), store());
    },
  };
}

/** The caps over the application's file store and options, both read from its container (a workflow's run). */
export const containerInlineFilesOf = (
  container: { readonly get: <T>(token: Class<T>) => T },
  clock: Pick<Clock, "now">,
  workflow: Class | undefined,
): InlineFiles =>
  inlineFilesOf(
    () => container.get(FileRepository),
    clock,
    workflow,
    container.get(ComponentOptions),
  );

/** What holds a tool's output to the caps: its files are owned by the root execution the call runs in. */
export interface ToolInlineFiles {
  /** Refuses what no offload can take, before anything of the output is read; changes nothing. */
  readonly check: (value: unknown) => void;
  /** Offloads what is over the caps, in place, into `staged`: written once the answer is cleared (#1763). */
  readonly offload: (value: unknown, staged: StagedFiles) => Promise<void>;
}

/** The caps for the output of a tool of the running step. */
export function toolInlineFilesOf(deps: {
  readonly container: { readonly get: <T>(token: Class<T>) => T };
  readonly clock?: Pick<Clock, "now"> | undefined;
}): ToolInlineFiles {
  const store = (): FileRepository => deps.container.get(FileRepository);
  return {
    check: (value) => {
      if (currentFrame() !== undefined) assertOffloadable(fileDescriptorsIn(value), store());
    },
    offload: async (value, staged) => {
      const execution = currentFrame()?.execution;
      if (execution === undefined) return;
      await inlineFilesOf(
        () => staged.over(store()),
        deps.clock ?? systemClock,
        execution.workflow.type,
        deps.container.get(ComponentOptions),
      ).offload(value, {
        tenantId: execution.tenant.tenantId,
        ownerId: rootFactsOf(execution).executionId,
      });
    },
  };
}
