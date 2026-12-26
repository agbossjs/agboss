import type { CommandContext } from "../cli/context.js";
import { openLocalOperatorSurface, type LocalSurfaceOptions } from "./local-surface.js";
import type { OperatorSurface } from "./operator-surface.js";
import { RemoteClient } from "./remote-client.js";
import { isRemote, remoteTargetOf } from "./remote-options.js";
import { remoteSurfaceOf } from "./remote-surface.js";

/**
 * The surface an operator command calls (#1626): the control plane at `--remote <url>` (or `AGBOSS_REMOTE_URL`), which
 * needs no project and no database credentials, else this process's own application (`local-surface.ts`).
 */
export async function openOperatorSurface(
  context: CommandContext,
  options: LocalSurfaceOptions,
): Promise<OperatorSurface> {
  if (!isRemote(context)) return openLocalOperatorSurface(context, options);
  return remoteSurfaceOf(await remoteClientOf(context));
}

/** The client of the control plane the command goes to. */
export async function remoteClientOf(
  context: CommandContext,
  options?: { readonly allowLocalOptions?: boolean },
): Promise<RemoteClient> {
  const target = await remoteTargetOf(context, options);
  return new RemoteClient(target, context.io.fetch ?? fetch, context.auditDegraded);
}
