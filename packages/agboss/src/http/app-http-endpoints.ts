import { a2aHttpListener, type A2AHttpListenerOptions } from "../a2a/a2a-http.js";
import type { App } from "../app/types.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { mcpHttpListener, type McpHttpListenerOptions } from "../mcp/mcp-http-listener.js";
import { mcpServerOptionsOf } from "../mcp/mcp-service-helpers.js";
import type { HttpEndpointMount, NodeHttpHandler } from "./app-http-types.js";

type Listening = Pick<A2AHttpListenerOptions, "publicUrl" | "onError">;

/** The options both listeners take of a mount: its endpoint, who calls, the path, the body bound. */
const commonOf = (mount: HttpEndpointMount) => ({
  endpoint: mount.endpoint,
  base: mount.base,
  ...(mount.authenticator === undefined ? {} : { authenticator: mount.authenticator }),
  ...(mount.allowAnonymous === undefined ? {} : { allowAnonymous: mount.allowAnonymous }),
  ...(mount.maxBodySize === undefined ? {} : { maxBodySize: mount.maxBodySize }),
});

/**
 * The listener of an endpoint mount: an `@McpEndpoint` is served by `mcpHttpListener`, any other listed endpoint by
 * `a2aHttpListener` (which refuses what is no `@A2AEndpoint`). The listener's own checks — the authenticator, the listing in
 * `@Application({ endpoints })`, the public URL — run now, so a wrong mount fails before the server listens.
 */
export function endpointListenerOf<TApp>(
  app: App<TApp>,
  mount: HttpEndpointMount,
  listening: Partial<Listening>,
): NodeHttpHandler {
  const { publicUrl, onError } = listening;
  const hosted = onError === undefined ? {} : { onError };
  if (mcpServerOptionsOf(mount.endpoint) !== undefined)
    return mcpHttpListener(app, {
      ...commonOf(mount),
      ...hosted,
      ...(publicUrl === undefined ? {} : { publicUrl }),
    } satisfies McpHttpListenerOptions);
  if (publicUrl === undefined)
    throw new ConfigError.Option({
      message: `[http.public-url-required] ${mount.endpoint.name} is served at ${mount.base}: its card names where callers reach it — set publicUrl`,
    });
  return a2aHttpListener(app, { ...commonOf(mount), ...hosted, publicUrl });
}
