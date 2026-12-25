import { fileURLToPath, pathToFileURL } from "node:url";
import { lazyLoad } from "../../infrastructure/clock.js";
import { builtApplicationOf } from "../../application/create-app.js";
import { adoptTemporaryFile } from "../../storage/drivers.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import { remoteChildSignals } from "../../flow/runtime/remote/remote-child-signals.js";
import { ForkPermit } from "./fork-permit.js";
import { FORK_ENV, answerSupervisor, forkSpecOf, tellSupervisor } from "./isolated-fork.js";

/**
 * The process of an isolated worker (#1286b): started by `isolated-fork.ts`, it loads the entry
 * module, builds the application as a fork — its one worker claims the child it was started for by
 * its id and runs it; no sweep, no general claim — and closes the application, then exits, once that
 * child ended or paused. While that child only waits for children of its own the process says so to its supervisor, which gives its step
 * slot to another meanwhile; its next step waits until the supervisor has one for it again (`ForkPermit`). A closed channel to the supervisor closes it too. The child is claimed
 * under this process's own `instanceId`: when the process dies, its lease expires and a live worker
 * takes the child over.
 */

const spec = forkSpecOf(process.env);
if (spec === undefined)
  throw new Error(`${FORK_ENV} is not set: this module is started by a supervisor`);
Reflect.deleteProperty(process.env, FORK_ENV);
if (spec.databasePath !== undefined) adoptTemporaryFile(spec.databasePath);

const entry = spec.entry.startsWith("file:") ? spec.entry : pathToFileURL(spec.entry).href;
const loaded = (await lazyLoad(import(entry))) as { readonly default?: unknown };
if (typeof loaded.default !== "function")
  throw new Error(`${spec.entry} has no default export: it must export the @Application class`);

let resolveEnded = (): void => undefined;
const ended = new Promise<void>((resolve) => {
  resolveEnded = resolve;
});
process.once("disconnect", resolveEnded);
const permit = new ForkPermit(tellSupervisor);
const own = treeKeyOf(spec.tenantId, spec.executionId);
remoteChildSignals.onParentWaits((key, isWaiting) => {
  if (key === own) permit.waits(isWaiting);
});
answerSupervisor((wait) => {
  permit.given(wait);
});
const built = await builtApplicationOf(
  loaded.default as new () => unknown,
  {
    ...(spec.profile === undefined ? {} : { profile: spec.profile }),
    // given to this start alone: in `process.env` every process the child starts would inherit it
    ...(typeof spec.manifestPath !== "string"
      ? {}
      : { processEnv: { ...process.env, AGBOSS_MANIFEST_PATH: spec.manifestPath } }),
  },
  {
    // #1758: the program of this process is the framework's module; the build's code is the application's
    entry: fileURLToPath(entry),
    // what lies beside that module stopped no start of the parent: were it to refuse this one, the child would be forked for without end
    hasNoManifest: spec.manifestPath === null,
    registersBuild: true,
    isolatedChild: {
      tenantId: spec.tenantId,
      executionId: spec.executionId,
      permit,
      onClaimed: (claimedAs) => {
        tellSupervisor({ claimedAs });
      },
      onEnded: () => {
        tellSupervisor({ hasEnded: true });
        resolveEnded();
      },
    },
  },
);
await ended;
await built.app.close();
process.exit(0);
