import { DeploySeverity, type DeployProblem } from "./deploy-model.js";
import type { Parsed } from "./manifest-read.js";

/** What is at `path` of a parsed manifest, without trusting its shape: `undefined` for what is not there. */
export const at = (value: Parsed | undefined, ...path: readonly string[]): Parsed | undefined => {
  let current: Parsed | undefined = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = Object.hasOwn(current, key) ? current[key] : undefined;
  }
  return current;
};

const isAbsent = (value: Parsed | undefined): value is undefined | null =>
  value === undefined || value === null;

/** The text at `path`, whatever it is that is no text being none: for telling documents apart, where no rule hangs on it. */
export const textAt = (
  value: Parsed | undefined,
  ...path: readonly string[]
): string | undefined => {
  const found = at(value, ...path);
  return typeof found === "string" ? found : undefined;
};

const SHOWN = 60;
const shownOf = (value: Parsed): string => JSON.stringify(value).slice(0, SHOWN);

/** A document of a file as the unit readers take it: a value they cannot interpret is a problem, never a default. */
export class Reading {
  readonly problems: DeployProblem[] = [];
  constructor(readonly file: string) {}

  note(code: string, severity: DeploySeverity, message: string): void {
    this.problems.push({ code, severity, file: this.file, message });
  }

  /** A value of the manifest that says nothing a rule can be proved with. */
  unreadable(what: string, why: string): void {
    this.note("deploy.field-unreadable", DeploySeverity.Error, `${what} ${why}`);
  }

  /** The whole number at `path`: a number of the document, not a text of digits — the platforms refuse one there. */
  count(value: Parsed | undefined, ...path: readonly string[]): number | undefined {
    const found = at(value, ...path);
    if (isAbsent(found)) return undefined;
    if (typeof found === "number" && Number.isInteger(found) && found >= 0) return found;
    this.unreadable(path.join("."), `is ${shownOf(found)}, not a whole number`);
    return undefined;
  }

  /** The text at `path`. */
  text(value: Parsed | undefined, ...path: readonly string[]): string | undefined {
    const found = at(value, ...path);
    if (isAbsent(found)) return undefined;
    if (typeof found === "string") return found;
    this.unreadable(path.join("."), `is ${shownOf(found)}, not a text`);
    return undefined;
  }

  /** The whole number a text at `path` spells: an annotation and a tag hold texts alone, `"5"` and not `5`. */
  spelledCount(value: Parsed | undefined, ...path: readonly string[]): number | undefined {
    const found = this.text(value, ...path);
    if (found === undefined) return undefined;
    if (/^\d+$/.test(found)) return Number(found);
    this.unreadable(path.join("."), `is ${shownOf(found)}, which spells no whole number`);
    return undefined;
  }

  /** The list at `path`; none for what is not there. */
  list(value: Parsed | undefined, ...path: readonly string[]): readonly Parsed[] {
    const found = at(value, ...path);
    if (isAbsent(found)) return [];
    if (Array.isArray(found)) return found;
    this.unreadable(path.join("."), `is ${shownOf(found)}, not a list`);
    return [];
  }

  /** The words of a command: every item of the list at `path`, which are texts. */
  words(value: Parsed | undefined, ...path: readonly string[]): readonly string[] {
    return this.list(value, ...path).flatMap((word) => {
      if (typeof word === "string") return [word];
      this.unreadable(path.join("."), `holds ${shownOf(word)}, not a text`);
      return [];
    });
  }
}
