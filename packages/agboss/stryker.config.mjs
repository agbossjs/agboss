import process from "node:process";
import { timeoutOf } from "../../scripts/stryker-timeouts-ms.mjs";
import * as ranges from "../../scripts/stryker-ranges.mjs";
import * as core from "../../scripts/stryker-ranges-core.mjs";
import * as a2a from "../../scripts/stryker-ranges-a2a.mjs";
import * as language from "../../scripts/stryker-ranges-language.mjs";
import * as models from "../../scripts/stryker-ranges-models.mjs";
import * as gemini from "../../scripts/stryker-ranges-gemini.mjs";
import * as embeddings from "../../scripts/stryker-ranges-embeddings.mjs";
import * as reflection from "../../scripts/stryker-ranges-reflection.mjs";
import * as experiments from "../../scripts/stryker-ranges-experiments.mjs";
import * as schedules from "../../scripts/stryker-ranges-schedules.mjs";
import * as proofs from "../../scripts/stryker-ranges-proofs.mjs";
import * as observability from "../../scripts/stryker-ranges-observability.mjs";

/**
 * Mutation testing of the payment-relevant modules (#533 item 3, AC3; #626): every mutant is killed
 * by a test or justified in writing where it stands (a `Stryker disable` comment naming only the
 * mutator whose one mutant on the next line is equivalent, with the reason, #619, #1353: `scripts/stryker-disables.mjs`
 * fails a disable that hides two, none, or sits in a range; an invariant is
 * read with `definedOf`, not an `if` whose other side never runs). The score is gated
 * in CI (`thresholds.break`). The modules are split in shards, one CI job each (#626: a cold run of
 * one set took about 50 min): `MUTATION_SHARD` picks one — its modules, the tests that kill them
 * and its own incremental file (`reports/stryker-incremental-<shard>.json`, cached by CI per shard).
 * Locally: `MUTATION_SHARD=<shard> npm run test:mutation` (3 workers at most).
 */
export const SHARDS = {
  "fencing-leases": core.fencingLeasesShard(),
  "fencing-memory-fence": core.fencingMemoryFenceShard(),
  "fencing-memory-hold": core.fencingMemoryHoldShard(),
  "fencing-sqlite": core.fencingSqliteShard(),
  "fencing-effects-stores": core.fencingEffectsStoresShard(),
  "fencing-effects-calls": core.fencingEffectsCallsShard(),
  "fencing-effects-protocol": core.fencingEffectsProtocolShard(),
  "sqlite-stores": core.sqliteStoresShard(),
  // #1356: the SQLite stores' other files, one shard each (a cold run of the one shard took past 240 min)
  "sqlite-tx": core.sqliteTxShard(),
  "sqlite-gate": core.sqliteGateShard(),
  "sqlite-calls": core.sqliteCallsShard(),
  "keys-and-calls-identity": core.keysAndCallsIdentityShard(),
  "keys-and-calls-idempotency": core.keysAndCallsIdempotencyShard(),
  "keys-and-calls-settle": core.keysAndCallsSettleShard(),
  "keys-and-calls-runtime": core.keysAndCallsRuntimeShard(),
  // the holder's side of a takeover (#633): a lease yielded only while every caller waits and no
  // step runs (#471), a release that waits for its attempts (#508), the takes and their reports
  // (#501, #520), a hand-over that is not a failure (P5)
  takeover: ranges.takeoverShard(),
  "recovery-takeover": core.recoveryTakeoverShard(),
  "recovery-wakes": core.recoveryWakesShard(),
  "recovery-pass": core.recoveryPassShard(),
  "recovery-ends": core.recoveryEndsShard(),
  "undo-unknown": core.undoUnknownShard(),
  "undo-entries": core.undoEntriesShard(),
  "undo-core": core.undoCoreShard(),
  "unwind-flow": core.unwindFlowShard(),
  "unwind-calls": core.unwindCallsShard(),
  "unwind-root": core.unwindRootShard(),
  "unwind-state": core.unwindStateShard(),
  "unwind-steps": core.unwindStepsShard(),
  // #1621: whose an effect is, who relies on it, and whether its undo runs
  "undone-effects-undo": ranges.undoneEffectsUndoShard(),
  "undone-effects-writer": ranges.undoneEffectsWriterShard(),
  "undone-effects-verdict": ranges.undoneEffectsVerdictShard(),
  "undone-effects-flow": ranges.undoneEffectsFlowShard(),
  money: core.moneyShard(),
  // spend (#1356): what a call or a service cost and which usage counts, the budget's rules and the run's budgets
  spend: ranges.spendShard(),
  // cancel and lost leases (#1356): the cancel of a thread and of a resting tree, what a lease reports and releases
  "cancel-requests": ranges.cancelRequestsShard(),
  "cancel-pause": ranges.cancelPauseShard(),
  "cancel-leases": ranges.cancelLeasesShard(),
  // the fenced effects a component injects, the fence a step reads, the components that reach a fencing service (#1356)
  "fenced-reach": ranges.fencedReachShard(),
  // the built-in pause stores, their notices and the rate limits (#1356)
  "pauses-stores": ranges.pausesStoresShard(),
  "pauses-transitions": ranges.pausesTransitionsShard(),
  "pauses-records": ranges.pausesRecordsShard(),
  "pauses-reassign": ranges.pausesReassignShard(),
  "pauses-answers": ranges.pausesAnswersShard(),
  "pauses-sqlite": ranges.pausesSqliteShard(),
  "pause-notices": ranges.pauseNoticesShard(),
  // #1492: a channel's poll of a pause it sent: the claim, the outcomes, the look, the pace, the guard
  "pause-poll": ranges.pausePollShard(),
  "rate-limits": models.rateLimitsShard(),
  "a2a-tasks": a2a.a2aTasksShard(),
  "a2a-server": a2a.a2aServerShard(),
  "a2a-client": a2a.a2aClientShard(),
  "a2a-direct": a2a.a2aDirectShard(),
  stream: a2a.streamShard(),
  // #1069: the store-call bound (#928) — no call waits for ever on a store —, its outcome
  // classification, the per-step iterator bound and the command-timeout count, SQLite's own
  // classification of an unknown outcome (#1017), the lease's abandon and scope
  "store-bound": ranges.storeBoundShard(),
  // #1244: the A2A file fetch (SSRF guard, own connection, HTTP/1.1 parser: #1138), the files' options and scrub
  "a2a-files": ranges.a2aFilesShard(),
  // #1269: the files for models (#899) — views, the redacted copy and its cache, the redactor's values and
  // regions, answer and tool files, the start rules; and the PII key hierarchy: tokens, the policy set's
  // hash, the redaction and mask cache keys. One shard `files-pii` until #1696: it outgrew the four-hour job.
  files: ranges.filesShard(),
  "pii-keys": ranges.piiKeysShard(),
  "pii-media": ranges.piiMediaShard(),
  "pii-text": ranges.piiTextShard(),
  "pii-names": ranges.piiNamesShard(),
  "pii-observed": ranges.piiObservedShard(),
  "pii-sealed": ranges.piiSealedShard(),
  "pii-withheld": ranges.piiWithheldShard(),
  // #1466, #1467: the approval ledger, the signers' registry, SSHSIG and the protected surfaces: a forged approval is a gate turned green
  trust: ranges.trustShard(),
  // #1461: the build manifest, its attestation and what start verifies; the guard of a served model snapshot
  manifest: ranges.manifestShard(),
  // #1465: the relation between two resume snapshots, the build store, who may continue an execution, the hold of what no live build can continue
  resume: ranges.resumeShard(),
  // #1459: the effect guard, the matrix of a scope and an effect: a step's statement is held against what it calls at run time
  "effect-guard": ranges.effectGuardShard(),
  // #1620: a dry run answers every write instead of making it; the seam list that fails closed
  "dry-run": ranges.dryRunShard(),
  // #1621: the state a fork starts from, and the refusals before any model call
  "fork-state": ranges.forkStateShard(),
  "fork-source": ranges.forkSourceShard(),
  "fork-exec": ranges.forkExecShard(),
  "fork-rules": ranges.forkRulesShard(),
  // #1457: the language's own claims: the scope runtime (what a node reads, what an edge writes, the outdating cascade,
  // hydration), the DTOs, the flow's worst-case bounds
  "scope-runtime": language.scopeRuntimeShard(),
  dto: language.dtoShard(),
  "flow-bounds": language.flowBoundsShard(),
  // the money, fence and cancel rules the completeness test of #1356 found in no shard (#1356)
  "money-runtime": ranges.moneyRuntimeShard(),
  "cancel-stores": ranges.cancelStoresShard(),
  "mesh-charge": ranges.meshChargeShard(),
  // what is counted once in a child's execution: the channels of the two states, a child's step in its parent,
  // a child on any instance and its queued pass, the end its worker announces; an outbound call's envelope and
  // a trusted MCP call that runs once (#1366)
  "once-state": ranges.onceStateShard(),
  "once-child-step": ranges.onceChildStepShard(),
  "once-child-remote": ranges.onceChildRemoteShard(),
  "once-child-worker": ranges.onceChildWorkerShard(),
  "once-child-settled": ranges.onceChildSettledShard(),
  "once-child-owed": ranges.onceChildOwedShard(),
  "once-mesh": ranges.onceMeshShard(),
  // the fence, lease and cancel rules the completeness test of #1356 found in no shard (#1366)
  "fence-checkpoint": ranges.fenceCheckpointShard(),
  "fence-tree": ranges.fenceTreeShard(),
  "fence-workers": ranges.fenceWorkersShard(),
  "fence-config": ranges.fenceConfigShard(),
  // #1610: the structured log — the pipeline that stamps, masks and orders an entry, the step logger, the JSON line, the OTel bridge
  logging: observability.loggingShard(),
  // #1611: the W3C trace context across hops — the strict reader, where a pass's trace begins (a caller's, a queued child's, a resume's, a takeover's) and the links it carries
  tracing: observability.tracingShard(),
  schedules: schedules.schedulesShard(),
  // #1613: the execution stream — its stores, the reader and its views, the masker and the recorder, the server-sent events
  "execution-stream": observability.executionStreamShard(),
  // #1665: online experiments — the ring, the statistics, the stores with their sticky pins
  experiments: experiments.experimentsShard(),
  // #1552: the hold policy — its defaults, the proof before an automatic lift, the notices once across the cluster, the timed cancel
  "hold-policy": ranges.holdPolicyShard(),
  "cancel-x-runs": ranges.cancelRunsShard(),
  "cancel-x-pauses": ranges.cancelPausesShard(),
  // the ledger written (#1366): how a run's spend reaches the ledger and its turn, the spend of a thread's memory,
  // of one branch of a launch, the price of an A2A call and the retention's cut of the ledger
  "ledger-run": ranges.ledgerRunShard(),
  "ledger-memory": ranges.ledgerMemoryShard(),
  "ledger-branch": ranges.ledgerBranchShard(),
  "ledger-a2a-client": ranges.ledgerA2aClientShard(),
  "ledger-retention": ranges.ledgerRetentionShard(),
  // the budget refusals (#1366): an agent's loop, the flow's visits and launches, the reading of a reply
  "budget-loop": ranges.budgetLoopShard(),
  "budget-flow": ranges.budgetFlowShard(),
  "budget-reply": ranges.budgetReplyShard(),
  // #1520, #1571: what a channel's message is matched to and what a person's reply is read as
  "channel-answers": ranges.channelAnswersShard(),
  // the assembly's rules on a limit or a price, mutated whole (#1366)
  "assembly-rules": ranges.assemblyRulesShard(),
  // the rest of what `assembly-rules` held before its cold run hit the job's 4 h limit (#1356)
  "assembly-flow": ranges.assemblyFlowShard(),
  "assembly-infra": ranges.assemblyInfraShard(),
  "assembly-options": ranges.assemblyOptionsShard(),
  "assembly-option-lists": ranges.assemblyOptionListsShard(),
  // #1457: the analyser's claims S6: the compensation analysis
  "flow-compensation": language.flowCompensationShard(),
  "flow-data": language.flowDataShard(),
  "flow-shape": language.flowShapeShard(),
  "flow-launch": language.flowLaunchShard(),
  // the bounds of time and tokens (#1462): the timeouts, `maxTokens`, `maxModelCalls`, what a call and a start can take at most
  "assembly-bounds": ranges.assemblyBoundsShard(),
  // erasure by key (#1471, ADR-0037): the job and block state, the claim that refuses a blocked start, the data maps' executors and the tombstones
  "erasure-engine": ranges.erasureEngineShard(),
  "erasure-run": ranges.erasureRunShard(),
  "erasure-actors-app": ranges.erasureActorsAppShard(),
  "erasure-memory-core": ranges.erasureMemoryCoreShard(),
  "erasure-memory-stores": ranges.erasureMemoryStoresShard(),
  "erasure-sqlite-core": ranges.erasureSqliteCoreShard(),
  "erasure-sqlite-stores": ranges.erasureSqliteStoresShard(),
  "erasure-actors-stores": ranges.erasureActorsStoresShard(),
  // #1661: the payload codec of a checkpoint — envelope, codecs, the bound on expansion, compress before seal
  "storage-compression": ranges.storageCompressionShard(),
  // #1617: the schema stamp of a SQLite file with its min reader, and the report of it
  "storage-migrations": ranges.storageMigrationsShard(),
  // #1617: the cloud HTTP adapter — probes, mounts, the drain, the fetch bridge
  "http-adapter": ranges.httpAdapterShard(),
  // #1617: the deployment manifests, written and read back, and the rules of agboss deploy check — the grace, the liveness window, the probes, SQLite, billing, scale to zero, the connection budget
  "deploy-rules": ranges.deployRulesShard(),
  // #1468: the holdout in custody — the digest-pinned reference, the signed state and its replay, the budget, the gap, the protected-ref predicate, the one run of a suite
  holdout: ranges.holdoutShard(),
  // #863: the replay cache — the manifest, the fail-closed entry lookup, the session, the run and the judge verdict through it
  replay: ranges.replayShard(),
  // #1550: the expected cost and latency of a start — the percentiles, the tree summary, the soft limits
  expectations: ranges.expectationsShard(),
  // #1517: the native Anthropic driver: the wire, the stream, the cache planner, the usage it counts
  anthropic: models.anthropicShard(),
  // #1618: the cloud auth (SigV4, credentials, tokens), and the native Bedrock and Azure OpenAI drivers over it
  "cloud-auth": models.cloudAuthShard(),
  // #1619: a secret a cloud store rotates under the running application — the live cell, the fail-closed start, the fail-open refresh, the refusal
  "environments-secrets": models.environmentsSecretsShard(),
  // #1626: the remote control plane's authentication and RBAC: the lattice, the principal's admission, the OIDC verifier, the static bearer
  "control-plane": models.controlPlaneAuthShard(),
  "models-bedrock": models.bedrockShard(),
  "models-azure": models.azureShard(),
  // #1745: a model call's attempts over HTTP — the runner, the breaker, the provider's fetch, the per-attempt headers
  "model-calls": models.modelCallsShard(),
  // #1529: an operator's directive — the fence row's rules, the history's merge, the seal, the call, the delivery
  steer: ranges.steerShard(),
  // #1614 (ADR-0045): the durable root queue — app.enqueue, the sealed payload, the worker's claim, the cancel of a queued root, the stores' rows
  "root-queue-enqueue": ranges.rootQueueEnqueueShard(),
  "root-queue-run": ranges.rootQueueRunShard(),
  "root-queue-workers": ranges.rootQueueWorkersShard(),
  "root-queue-memory-ops": ranges.rootQueueMemoryOpsShard(),
  "root-queue-memory-variants": ranges.rootQueueMemoryVariantsShard(),
  "root-queue-sqlite": ranges.rootQueueSqliteShard(),
  // #1664: the reflection rollups — a delta's additions, the key of a bucket, the reads' scope, the anomaly ring, the stores' rows
  "reflection-rollup": reflection.reflectionRollupShard(),
  "reflection-policy": reflection.reflectionPolicyShard(),
  "reflection-scoring": reflection.reflectionScoringShard(),
  "reflection-hooks": reflection.reflectionHooksShard(),
  "reflection-checks": reflection.reflectionChecksShard(),
  "reflection-memory": reflection.reflectionMemoryShard(),
  "reflection-sqlite": reflection.reflectionSqliteShard(),
  // #786: the wake demand of a pool at zero — the stores' counts, the cluster's leases, the sum, the gauges, the KEDA query
  "unleased-roots": ranges.unleasedRootsShard(),
  // #1616: the tenants' share of the durable queues — the options, the claim order, the virtual time, the cap per tenant
  "queue-fairness": ranges.queueFairnessShard(),
  // #1477: the shadow replay — the frozen world (the cassette, the boundaries, the network block) and the verdict: a mutant no
  // test kills is a replay that reaches a live tool, a webhook or a store, or a divergence told as a match
  shadow: ranges.shadowShard(),
  // #1612: the provider, RAG and channel metrics — what a call, a retrieval, a rerank and a delivery tell the meters,
  // the `model` label's bound, the breaker's state set and the call's outcome read from its failure
  metrics: observability.metricsShard(),
  // #1703: decision feature sets — what a feature's version is made of, the set's, a pick, the xor of questions and features,
  // the answers kept with their versions, a workflow's sets checked: a mutant no test kills is a changed feature that keeps
  // its version (a stale build or recording taken as current) or a version that moves with a group; the cassette's check
  // of what changed since it was recorded (vcr-feature-check) is in it
  features: ranges.featuresShard(),
  // #1623, #1625: the $0 path fuzzer and the crash-recovery helper, and what runs them with no test
  fuzz: proofs.fuzzShard(),
  chaos: proofs.chaosShard(),
  // #1518: the native Gemini drivers — the wire, the service-account token, the usage and the guard's reading of Gemini's events
  gemini: gemini.geminiShard(),
  // #1519: embeddings — the drivers' wire, the batched run and its budget check, the priced call, the assembly checks
  embeddings: embeddings.embeddingsShard(),
  // #1551: hybrid retrieval — the policy, the capabilities and their checks, the fusion, the pipeline's read, the composite
  "rag-hybrid": embeddings.ragHybridShard(),
};

const shard = process.env.MUTATION_SHARD ?? "fencing-leases";
const chosen = SHARDS[shard];
if (chosen === undefined)
  throw new Error(`MUTATION_SHARD: "${shard}" is none of ${Object.keys(SHARDS).join(", ")}`);

export default {
  testRunner: "vitest",
  vitest: { configFile: chosen.configFile },
  plugins: ["@stryker-mutator/vitest-runner"],
  mutate: chosen.mutate,
  coverageAnalysis: "perTest",
  concurrency: 3,
  incremental: true,
  // FORCE=1 is `--force`: every mutant runs again, a reused incremental file cannot report a false 100 %
  force: process.env.FORCE === "1",
  incrementalFile: `reports/stryker-incremental-${shard}.json`,
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: `reports/mutation/${shard}.json` },
  thresholds: { high: 100, low: 95, break: 100 },
  // #1367: timeoutFactor x the covering tests' net time + timeoutMS is above 3 x the whole run (stryker-timeouts-ms.mjs)
  timeoutMS: timeoutOf(shard),
  timeoutFactor: 3,
  // #1242: the initial run of a shard's tests under coverage, bounded by Stryker at 5 min unless set:
  // the fencing and keys-and-calls dry runs took up to 4 min 46 s on a slow runner and failed there
  // at exactly 5 min (#1207, #1138), with no test hung. 10 min keeps a hang bounded and a slow runner green.
  dryRunTimeoutMinutes: 10,
  tempDirName: `.stryker-tmp-${shard}`,
};
