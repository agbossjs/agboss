# Architecture Decision Records

One page per significant, hard-to-reverse decision: `ADR-NNNN-Title`, from
[the template](ADR-Template). Written when the implementing PR is merged, linked from its issue.

| ADR                                                                                                                        | Status   |
| -------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0001 — Jev as default router](ADR-0001-Jev-default-router)                                                                | Accepted |
| [0002 — Template ships only the Agent Core + CLI](ADR-0002-Core-and-CLI-only)                                              | Accepted |
| [0003 — Typed tools and MCP facades](ADR-0003-Typed-tools-and-MCP-facades)                                                 | Accepted |
| [0004 — Pause in projects, seam in the core](ADR-0004-Pause-seam)                                                          | Accepted |
| [0005 — Tracing with self-hosted Langfuse](ADR-0005-Tracing-with-self-hosted-Langfuse)                                     | Accepted |
| [0006 — Quality-gated reasoning attempts](ADR-0006-Quality-gated-reasoning-attempts)                                       | Superseded by 0015 |
| [0007 — Conversation memory as a FIFO queue of summaries](ADR-0007-Conversation-memory-as-a-FIFO-queue-of-summaries)       | Accepted |
| [0008 — Declarative profiles over a typed base, explicit versions](ADR-0008-Declarative-profiles-and-explicit-versions)    | Accepted |
| [0009 — Angular-style components with constructor injection](ADR-0009-Angular-style-components-with-constructor-injection) | Accepted |
| [0010 — RAG as a contract, implementations by the developer](ADR-0010-RAG-as-a-contract)                                   | Accepted |
| [0011 — GraphCompose: framework package and examples apart](ADR-0011-graphInject-framework-package-and-examples-apart)    | Accepted (its in-repo job-scout superseded by 0025) |
| [0012 — Rename to GraphCompose](ADR-0012-Rename-to-GraphCompose)                                                           | Superseded by 0018 |
| [0013 — DTO classes instead of zod](ADR-0013-DTO-classes-instead-of-zod)                                                    | Accepted |
| [0014 — The workflow file is the graph (transitions), the hub router removed](ADR-0014-Graph-as-transitions)               | Superseded by 0019 |
| [0015 — Own agent loop instead of `createAgent`](ADR-0015-Own-agent-loop)                                                   | Accepted |
| [0016 — Model providers as components, settings checked against models](ADR-0016-Model-providers)                         | Accepted |
| [0017 — Fork-Join and Parallel Execution](ADR-0017-Fork-Join-and-Parallel-Execution) | Superseded by 0019 (parallel forms: #273) |
| [0018 — Rename to AGBoss](ADR-0018-Rename-to-AGBoss) | Accepted |
| [0019 — The flow as paths, with a path scope and generated types](ADR-0019-Flow-as-paths-with-path-scope) | Accepted (its rollback bullet replaced by 0020) |
| [0020 — Declared compensation: explicit where a path can say it, automatic where none can](ADR-0020-Declared-compensation) | Accepted |
| [0021 — Project skills shipped with the framework](ADR-0021-Project-skills-shipped-with-the-framework) | Accepted; folder superseded by 0029 |
| [0022 — Child workflows as runs of their own](ADR-0022-Child-workflows-as-runs-of-their-own) | Accepted (reverses #263 S24) |
| [0023 — The execution fence on the context](ADR-0023-Execution-fence-on-the-context) | Accepted |
| [0024 — Published store contract suites](ADR-0024-Published-store-contract-suites) | Accepted |
| [0025 — Examples live in agbossjs/agboss-examples](ADR-0025-Examples-live-in-agbossjs-agboss-examples) | Accepted |
| [0026 — Fenced effects check the lease in the same transaction](ADR-0026-Fenced-effects-check-the-lease-in-the-same-transaction) | Accepted |
| [0027 — An intent before every outbound call; reconcile, never resend blindly](ADR-0027-An-intent-before-every-outbound-call) | Accepted |
| [0028 — Failures cross instances as their records](ADR-0028-Failures-cross-instances-as-their-records) | Accepted |
| [0029 — Skills in .agents/skills with a Claude link](ADR-0029-Skills-in-agents-skills-with-claude-link) | Accepted |
| [0030 — A cancel is a fence](ADR-0030-A-cancel-is-a-fence) | Accepted |
| [0031 — At-least-once pause notices written with the pause's change](ADR-0031-At-least-once-pause-notices) | Accepted |
| [0032 — Every store call is bounded](ADR-0032-Every-store-call-is-bounded) | Accepted |
| [0033 — A pause has a deadline decided in the store](ADR-0033-A-pause-has-a-deadline) | Accepted |
| [0034 — Schema upgrades stop the old version first](ADR-0034-Schema-upgrades-stop-the-old-version-first) | Superseded by 0044 |
| [0035 — Working-time deadlines are computed once, when the pause opens](ADR-0035-Working-time-deadlines-are-computed-once-at-pause-open) | Accepted |
| [0036 — Files reach models through sources and views](ADR-0036-Files-reach-models-through-views) | Accepted |
| [0037 — Erasure is a two-phase fence on the tree-fence row](ADR-0037-Erasure-is-a-two-phase-fence-on-the-tree-fence-row) | Accepted |
| [0038 — Approval is a signed ledger bound to the protected surface](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface) | Accepted |
| [0039 — Three layers: the language, compatibility and the project gate](ADR-0039-Three-layers-the-language-compatibility-and-the-project-gate) | Accepted |
| [0040 — A tree the framework cannot continue is held, not failed](ADR-0040-A-tree-that-cannot-be-continued-is-held-not-failed) | Accepted |
| [0041 — A write is checked twice: by the source, and by a guard in the call](ADR-0041-A-write-is-checked-twice) | Accepted |
| [0042 — A build is a manifest, and start verifies it](ADR-0042-A-build-is-a-manifest-that-start-verifies) | Accepted |
| [0043 — Resume across a deployment is a proof between two snapshots](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots) | Accepted |
| [0044 — Store migrations are expand or contract; an N-1 build reads what an expand adds](ADR-0044-Expand-contract-online-store-migrations) | Accepted |
| [0045 — Execution roles and a durable root queue](ADR-0045-Execution-roles-and-durable-root-queue) | Accepted |
| [0046 — A dry run intercepts writes at the effect and Idempotency seams](ADR-0046-Dry-run-intercepts-writes-at-the-effect-and-idempotency-seams) | Accepted |
| [0047 — The remote control plane derives the actor from the authenticated identity](ADR-0047-Remote-control-plane-derives-actor-from-authenticated-identity) | Accepted |
| [0048 — Online experiments, per-variant auto-rollback and build-pinned canaries](ADR-0048-Online-experiments-auto-rollback-and-build-pinned-canaries) | Accepted (local part) |
| [0049 — Profile-bound rotating secrets and IAM database credentials](ADR-0049-Profile-bound-rotating-secrets-and-IAM-database-pools) | Accepted |
