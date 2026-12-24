import type { DeployMount, DeployStorage } from "./deploy-model.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import type { Parsed } from "./manifest-read.js";

const POD = ["spec", "template", "spec"] as const;

/** The volumes of the pod by name, a claim template of a `StatefulSet` being a claim. */
function volumesOf(document: Parsed, reading: Reading): ReadonlyMap<string | undefined, Parsed> {
  const own = reading
    .list(document, ...POD, "volumes")
    .map((volume) => [textAt(volume, "name"), volume] as const);
  const templates = reading.list(document, "spec", "volumeClaimTemplates").map((one) => {
    const name = textAt(one, "metadata", "name");
    return [name, { persistentVolumeClaim: { claimName: name ?? "" } }] as const;
  });
  return new Map<string | undefined, Parsed>([...own, ...templates]);
}

/** The type of a volume, for a message: the key beside its name. */
const typeOf = (volume: Parsed | undefined): string =>
  typeof volume === "object" && volume !== null
    ? (Object.keys(volume).find((key) => key !== "name") ?? "of no type")
    : "that the pod does not have";

/** Whether what is written at a mount outlives the pod: a claim, mounted to write, at a folder that is the same for the next pod. */
function mountOf(mount: Parsed, volume: Parsed | undefined, reading: Reading): DeployMount {
  const path = reading.text(mount, "mountPath") ?? "/";
  const claim = at(volume, "persistentVolumeClaim");
  if (at(claim, "claimName") === undefined)
    return { path, keeps: false, what: `a volume ${typeOf(volume)}, which is no claim` };
  if (at(mount, "readOnly") === true || at(claim, "readOnly") === true)
    return { path, keeps: false, what: "a claim it may only read" };
  if (at(mount, "subPathExpr") !== undefined)
    return { path, keeps: undefined, what: "a folder of a claim that its subPathExpr names" };
  return { path, keeps: true, what: "a claim" };
}

/** Where the container's files are, what its environment says, where it starts, and whether an update runs two pods at once. */
export function storageOf(
  document: Parsed,
  container: Parsed,
  words: readonly string[],
  reading: Reading,
): DeployStorage {
  const volumes = volumesOf(document, reading);
  const folder = reading.text(container, "workingDir");
  const script = words.join(" ");
  return {
    mounts: reading
      .list(container, "volumeMounts")
      .map((mount) => mountOf(mount, volumes.get(textAt(mount, "name")), reading)),
    environment: new Map(
      reading.list(container, "env").map((one) => {
        const name = textAt(one, "name") ?? "";
        const value = textAt(one, "value");
        // a reference to another variable, or one the command itself sets, says no path
        const isOpen = value?.includes("$(") === true || (name !== "" && script.includes(name));
        return [name, isOpen ? undefined : value] as const;
      }),
    ),
    workingDir: /\bcd\b/.test(script) ? undefined : folder,
    overlapsOnUpdate:
      textAt(document, "kind") === "Deployment" &&
      textAt(document, "spec", "strategy", "type") !== "Recreate",
  };
}
