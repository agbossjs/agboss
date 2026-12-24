import { ConfigError } from "../core/error-families/config-errors.js";

/** How a mount takes paths: exactly one (`/livez`, a webhook), or one and everything under it (`/mcp`, a route). */
export enum PathKind {
  Exact = "exact",
  Prefix = "prefix",
}

export interface PathMount {
  readonly kind: PathKind;
  readonly path: string;
  /** What names it in a refusal (`readinessPaths[1]`, `webhooks[0].path`). */
  readonly label: string;
}

const refused = (message: string): ConfigError.Option =>
  new ConfigError.Option({ message: `[http.mount-invalid] ${message} — nothing was listened on` });

/** A path of a mount: one slash first, no query, no fragment, no blank, no slash last (but `/` itself). */
export function checkedPath(mount: PathMount): void {
  const { path, label } = mount;
  if (!/^\/[^\s?#]*$/u.test(path) || (path.length > 1 && path.endsWith("/")))
    throw refused(
      `${label} is ${JSON.stringify(path)}, not a path that starts with "/" and ends without one`,
    );
}

/** Whether `inner` is `outer` or under it, by whole segments (`/a/b` is under `/a`, `/ab` is not). */
const isUnder = (inner: string, outer: string): boolean =>
  outer === "/" || inner === outer || inner.startsWith(`${outer}/`);

/** Whether two mounts take a path in common. */
function overlap(first: PathMount, second: PathMount): boolean {
  if (first.kind === PathKind.Exact && second.kind === PathKind.Exact)
    return first.path === second.path;
  if (first.kind === PathKind.Exact) return isUnder(first.path, second.path);
  if (second.kind === PathKind.Exact) return isUnder(second.path, first.path);
  return isUnder(first.path, second.path) || isUnder(second.path, first.path);
}

/** Every path valid, none taken twice: a collision is refused before the server listens (`ConfigError.Option`). */
export function checkedMounts(mounts: readonly PathMount[]): void {
  mounts.forEach(checkedPath);
  mounts.forEach((mount, index) => {
    const clash = mounts.slice(index + 1).find((other) => overlap(mount, other));
    if (clash !== undefined)
      throw refused(
        `${mount.label} (${mount.path}) and ${clash.label} (${clash.path}) take the same path`,
      );
  });
}
