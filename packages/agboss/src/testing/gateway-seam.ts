import type { BuildOptions } from "../app/app-deps.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { VirtualClock } from "./clock.js";
import type { ScriptBook } from "./script-book.js";
import { createScriptedGateway, kindsOf } from "./scripted-gateway.js";
import { vcrGatewayOverProviders, type VcrConfig } from "./vcr.js";

/**
 * The model seam of a test's apps: the scripted gateway, or — with `vcr` — the cassette's over the
 * real providers, which a recording builds as `createApp` does, its transports from the test app's
 * container (#439).
 */
export function gatewaySeamOf(
  workflows: readonly AssembledWorkflow[],
  vcr: VcrConfig | undefined,
  scripts: { readonly book: ScriptBook; readonly clock: VirtualClock },
  env: NodeJS.ProcessEnv,
): Pick<BuildOptions, "gateway" | "gatewayOverProviders"> {
  return vcr === undefined
    ? { gateway: createScriptedGateway(scripts.book, scripts.clock, kindsOf(workflows)) }
    : {
        gatewayOverProviders: vcrGatewayOverProviders(workflows, vcr, env, (failure) =>
          scripts.book.report(failure),
        ),
      };
}
