import type { ItemState } from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import type { RecordChange } from "./migrate-cases-transform.js";

/** What `agboss eval migrate-cases` reports (#1031). */

export const MIGRATE_COMMAND = "eval migrate-cases";

/** What one case became, by item id, and what that does to its approval. */
export interface MigratedCase {
  readonly item: string;
  readonly change: RecordChange.Rewritten | RecordChange.Renamed | RecordChange.Dropped;
  /** The item the case is now, for a rename. */
  readonly to?: string;
  /** The top-level fields that moved (never their values). */
  readonly fields: readonly string[];
  /** The state of the item before: `draft` when nobody signed it. */
  readonly before: ItemState;
  /** The state of the item after the migration; none under `--dry-run` (nothing was written to look at). */
  readonly after?: ItemState;
  /** The item has no approval that covers its content now: a person signs it. */
  readonly needsSignature: boolean;
  /** The semantic parts that moved (#1449): a signature of these needs an approved intent change. */
  readonly semantic?: readonly string[];
}

/** What the command did for one dataset. */
export interface MigratedDataset {
  readonly suite: string;
  readonly dataset: string;
  readonly records: number;
  readonly unchanged: number;
  readonly written: boolean;
}

/** One rename and the files it moved a name in. */
export interface MigratedRename {
  readonly from: string;
  readonly to: string;
  readonly kind: "node" | "suite" | "judge";
  readonly files: readonly { readonly file: string; readonly changes: number }[];
  /** A suite's or a judge's rename moves signed items: the command that signs them in one batch. */
  readonly nextCommand?: string;
}

/** The result of `eval migrate-cases`. */
export interface MigrateCasesResult {
  readonly dryRun: boolean;
  readonly datasets: readonly MigratedDataset[];
  readonly cases: readonly MigratedCase[];
  /** Suites with cases written in their source: not migrated; `eval extract-cases` makes them a dataset. */
  readonly inlineSuites: readonly {
    readonly suite: string;
    readonly cases: number;
    /** The command that makes the written cases a dataset. */
    readonly nextCommand: string;
  }[];
  /** The renames of the rename map, each with the files it rewrote (or would). */
  readonly renames: readonly MigratedRename[];
  readonly needsSignature: number;
  /** Always true when the command ends: the ledger, the registry and the policy are what they were. */
  readonly approvalsUntouched: true;
}

/** A refusal of the migration: a usage failure naming no value. */
export const refused = (code: string, message: string, hint?: string): CliError =>
  new CliError(
    "usage",
    code,
    `${message} — see agboss help ${MIGRATE_COMMAND}`,
    hint === undefined ? {} : { hint },
  );

export const itemOf = (suite: string, name: string): string => `case:${suite}/${name}`;
