// The `files` shard (#1696) and the split `pii-*` mutation shards, apart from stryker-ranges.mjs for max-lines.

/** The `files` shard (#1269, split from `files-pii` in #1696, split in #1609): answer/tool/input/history/visit files, bytes, inline cap/offload, runtime, and collect-files. */
export function filesShard() {
  return {
    configFile: "vitest.mutation-files.config.ts",
    mutate: [
      "src/files/{answer-files,answer-spend,assemble-files,batch-limits,decision-parts,file-bytes,file-needs,file-pieces,file-pool-excess,file-readers,file-runtime,files-schema,history-files,inline-cap,inline-offload,input-files,model-files,staged-files,tool-files,visit-files}.ts",
      // #899: the files of a tool's results as the model's messages: their limits, their masking and what reading them cost
      "src/graph/agent-loop/collect-files.ts",
    ],
  };
}

/** The `files-redaction` shard (split from `files`, #1609): redaction, masking, transcription, views, policy, rules, settings, ttl, errors. */
export function filesRedactionShard() {
  return {
    configFile: "vitest.mutation-files-redaction.config.ts",
    mutate: [
      "src/files/{file-errors,file-mask,file-policy,file-policy-problems,file-redactor,file-rule-codes,file-rules,file-settings,file-transcriber,file-ttl,file-views,guarded-files,incomplete-transcripts,model-file-transcriber-work,model-image-redactor-answer,model-image-redactor-work,redacted-view,redaction-regions,redaction-values,redactor-prompts,redactor-rules,sharp-check,workflow-file-policy}.ts",
    ],
  };
}

/** The `pii-keys` shard (split from `pii`). */
export function piiKeysShard() {
  return {
    configFile: "vitest.mutation-pii-keys.config.ts",
    mutate: [
      "src/pii/key-hierarchy.ts",
      "src/pii/tokens.ts",
      "src/pii/policy-set.ts",
      "src/pii/policy-searches.ts",
      "src/pii/policy-hash.ts",
      "src/pii/key-surrogates.ts",
      "src/pii/key-refusal.ts",
      "src/pii/object-keys.ts",
      "src/flow/context/tenant-scope.ts",
      "src/pii/masking.ts:33-89",
      "src/pii/mask-forms.ts",
      "src/pii/mask-failed-log.ts",
    ],
  };
}

/** The `pii-media` shard (split from `pii`). */
export function piiMediaShard() {
  return {
    configFile: "vitest.mutation-pii-media.config.ts",
    mutate: [
      "src/pii/decision-media-guard.ts",
      "src/llm/decision-media.ts",
      "src/llm/media-audit.ts",
      "src/pii/placeholder-reading.ts",
      "src/pii/action-reading.ts",
      "src/pii/value-findings.ts",
      "src/app/workflow-shapes.ts",
      "src/graph/agent-loop/declared-names.ts",
      "src/graph/agent-loop/refused-calls.ts",
      "src/graph/agent-loop/refused-arguments.ts",
      "src/logging/line-mask.ts",
      "src/logging/detector-wait.ts",
    ],
  };
}

/** The `pii-text` shard (split from `pii`). */
export function piiTextShard() {
  return {
    configFile: "vitest.mutation-pii-text.config.ts",
    mutate: [
      "src/pii/written-text.ts",
      "src/pii/sensitive-shapes.ts",
      "src/pii/sensitive-text.ts",
      "src/pii/text-reading.ts",
      "src/pii/parsed-json.ts",
      "src/pii/retokenised-text.ts",
    ],
  };
}

/** The `pii-names` shard (split from `pii`). */
export function piiNamesShard() {
  return {
    configFile: "vitest.mutation-pii-names.config.ts",
    mutate: [
      "src/pii/sensitive-names.ts",
      "src/pii/spoken-names.ts",
      "src/pii/known-values.ts",
      "src/pii/known-records.ts",
    ],
  };
}

/** The `pii-observed` shard (split from `pii`). */
export function piiObservedShard() {
  return {
    configFile: "vitest.mutation-pii-observed.config.ts",
    mutate: [
      "src/pii/observed-walk.ts",
      "src/pii/opaque-value.ts",
      "src/pii/framework-fields.ts",
      "src/pii/free-keys.ts",
      "src/pii/overlaps.ts",
      "src/pii/overlap-actions.ts",
      "src/pii/event-mask.ts",
      "src/pii/execution-mask.ts",
      "src/pii/final-output-mask.ts",
      "src/pii/hidden-on-failure.ts",
      "src/pii/observed-value.ts",
      "src/pii/sensitive-parts.ts",
      "src/pii/a2a-call-mask.ts",
    ],
  };
}

/** The `pii-sealed` shard (split from `pii`). */
export function piiSealedShard() {
  return {
    configFile: "vitest.mutation-pii-sealed.config.ts",
    mutate: [
      "src/app/sealed-checkpointer.ts",
      "src/application/sealed-infrastructure.ts",
      "src/app/sealed-outbound-calls.ts",
      "src/app/outbound-call-envelope.ts",
      "src/app/outbound-call-masks.ts",
      "src/app/history-finish.ts",
      "src/app/history-flow-part.ts",
    ],
  };
}

/** The `pii-withheld` shard (split from `pii`). */
export function piiWithheldShard() {
  return {
    configFile: "vitest.mutation-pii-withheld.config.ts",
    mutate: [
      "src/graph/agent-loop/withheld-answer.ts",
      "src/graph/agent-loop/withheld-advice.ts",
      "src/graph/agent-loop/ran-call.ts",
      "src/graph/agent-loop/collect-files.ts",
      "src/files/staged-files.ts",
      "src/files/answer-spend.ts",
      "src/infrastructure/tool-answer-withheld-record.ts",
      "src/tools/invalid-output.ts",
      "src/app/tool-answer-withheld.ts",
    ],
  };
}
