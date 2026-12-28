import type { IncomingMessage } from "node:http";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { ControlPlaneRefusal } from "./refusal.js";

/** Where a request of the control plane goes (#1626): the listener's base, the path under it, the values in the path. */

const DEFAULT_BASE = "/control/v1";

/** The base path, normalised: a leading slash, none at the end. */
export function baseOf(text: string | undefined): string {
  const base = (text ?? DEFAULT_BASE).replace(/\/+$/u, "");
  if (!base.startsWith("/") || base.includes("?") || base.includes("#"))
    throw new ConfigError.Option({
      message: "[control.base-invalid] base is a path that starts with a slash",
    });
  return base;
}

/**
 * The path under the base, or `undefined` for a request the listener does not serve. A target that is not the plain path it
 * resolves to — `//`, a dot segment, an absolute URL — is `400`: a proxy that filters the raw path and this listener must
 * never read two paths in one request.
 */
export function pathUnder(
  base: string,
  req: IncomingMessage,
): { path: string; query: URLSearchParams } | undefined {
  const target = req.url ?? "/";
  const raw =
    target.split("?", 1)[0] ??
    // Stryker disable next-line StringLiteral: split("?", 1) always returns at least one element so the fallback is unreachable
    "";
  const url =
    raw.startsWith("/") && !raw.startsWith("//")
      ? new URL(target, "http://control-plane.invalid")
      : undefined;
  if (url?.pathname !== raw)
    throw new ControlPlaneRefusal(400, "control.target-invalid", "the request target is no path");
  if (raw !== base && !raw.startsWith(`${base}/`)) return undefined;
  return { path: raw.slice(base.length), query: url.searchParams };
}

/** The decoded values of a path's segments; `undefined` when one is not valid UTF-8 percent-encoding. */
export function decoded(
  params: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  try {
    return Object.fromEntries(
      Object.entries(params).map(([name, value]) => [name, decodeURIComponent(value)]),
    );
  } catch {
    return undefined;
  }
}
