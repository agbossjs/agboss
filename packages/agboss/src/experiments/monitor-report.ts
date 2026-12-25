/** A variant of an experiment. */
export interface VariantId {
  readonly experimentId: string;
  readonly variantId: string;
}

/** A pass that is being made. */
export interface ReportParts {
  readonly aborted: (VariantId & { readonly reasons: readonly string[] })[];
  readonly ready: VariantId[];
  readonly withdrawn: VariantId[];
  readonly stepped: VariantId[];
  readonly promoted: VariantId[];
  readonly withoutControl: VariantId[];
  readonly unknown: (VariantId & { readonly missingRuns: number })[];
  readonly stale: string[];
  readonly failed: {
    readonly experimentId: string;
    readonly variantId?: string;
    readonly message: string;
  }[];
}

/** What one pass of the experiments' monitor did (#1665). */
export interface MonitorReport {
  readonly aborted: Readonly<ReportParts["aborted"]>;
  readonly ready: readonly VariantId[];
  /** Variants whose mark was taken back: the figures do not carry it any more. */
  readonly withdrawn: readonly VariantId[];
  /** Variants moved to the next of their `stepsBps`. */
  readonly stepped: readonly VariantId[];
  readonly promoted: readonly VariantId[];
  /** Variants with runs in hours control has none of: they are not judged against it, and never promoted on it. */
  readonly withoutControl: readonly VariantId[];
  /** Variants with runs that ended and that no rollup counts: they are taken for failed when a promotion is weighed. */
  readonly unknown: Readonly<ReportParts["unknown"]>;
  /** Experiments past `maxDuration`: flagged, never ended by it. */
  readonly stale: readonly string[];
  /** What could not be read or changed; the next pass tries again. */
  readonly failed: Readonly<ReportParts["failed"]>;
}

export const emptyReport = (): ReportParts => ({
  aborted: [],
  ready: [],
  withdrawn: [],
  stepped: [],
  promoted: [],
  withoutControl: [],
  unknown: [],
  stale: [],
  failed: [],
});

/** Which variant of which experiment. */
export const idOf = (
  { experimentId }: Pick<VariantId, "experimentId">,
  { variantId }: Pick<VariantId, "variantId">,
): VariantId => ({ experimentId, variantId });

/** The variants with runs no rollup counts. */
export const unknownIn = (
  verdicts: Readonly<Record<string, { readonly missingRuns: number }>>,
  record: Pick<VariantId, "experimentId">,
): ReportParts["unknown"] =>
  Object.entries(verdicts)
    .filter(([, { missingRuns }]) => missingRuns > 0)
    .map(([variantId, { missingRuns }]) => ({ ...idOf(record, { variantId }), missingRuns }));

/** What a failed read or change is reported by. */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
