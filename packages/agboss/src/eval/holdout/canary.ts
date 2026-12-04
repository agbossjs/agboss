import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The canary leak sweep (#1468, AC2): a hidden case carries a marker nothing else has, and everything a run writes or prints —
 * the report, the baseline, the logs, the caches — is searched for it. The marker is looked for as it is, as JSON writes it,
 * in base64 and in hex, and a hit is reported by where it was found, never by what was around it.
 */

/** The forms a text can carry a marker in. */
function formsOf(marker: string): readonly string[] {
  const bytes = Buffer.from(marker);
  return [
    marker,
    JSON.stringify(marker).slice(1, -1),
    encodeURIComponent(marker),
    bytes.toString("base64"),
    bytes.toString("base64url"),
    bytes.toString("hex"),
  ];
}

/** Whether `bytes` carry any of the markers in any of their forms. */
export function carriesCanaryBytes(bytes: Uint8Array, markers: readonly string[]): boolean {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return markers.some((marker) => formsOf(marker).some((form) => buffer.includes(form)));
}

/** Whether `text` carries any of the markers in any of their forms. */
export const carriesCanary = (text: string, markers: readonly string[]): boolean =>
  carriesCanaryBytes(Buffer.from(text), markers);

/** The files under `roots` (relative to `base`) that carry a marker; links are not followed. */
export function canarySweep(
  roots: readonly string[],
  markers: readonly string[],
  base: string = process.cwd(),
): readonly string[] {
  const found: string[] = [];
  const walk = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name));
      return;
    }
    if (stat.isFile() && carriesCanaryBytes(readFileSync(path), markers))
      found.push(relative(base, path));
  };
  for (const root of roots) walk(root);
  return found.sort();
}
