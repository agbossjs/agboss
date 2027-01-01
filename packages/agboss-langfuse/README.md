# @agboss/langfuse

`@agboss/langfuse` sends the traces of an [AGBoss](https://agboss.dev) application to
[Langfuse](https://langfuse.com). Its `LangfuseTracer` is a `TracingAdapter` you pass to
`createApp({ tracerProvider })`; the spans it exports are OpenTelemetry spans that your PII policies have
already masked.

**Version 0.1.4 · Updated 2027-01-03 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.4](https://github.com/agbossjs/agboss/blob/v0.1.4/CHANGELOG.md) · [Upgrading to 0.1.4](https://github.com/agbossjs/agboss/wiki/Upgrading-to-0.1.4)

## What does @agboss/langfuse do?

`@agboss/langfuse` connects an AGBoss application to [Langfuse](https://langfuse.com), on Langfuse
Cloud or a self-hosted server. It is a tracer provider with the Langfuse span processor, plus the link
from each execution to its conversation in Langfuse. The AGBoss core does not know Langfuse: it emits
vendor-neutral OpenTelemetry spans on the `tracerProvider` you give it, and this package is the
Langfuse end of them.

The core applies the `@PiiPolicy` policies of the workflow (and of every ancestor workflow of a child)
to each value **before** it is set on a span, so a provider, a processor or an exporter never sees an
unmasked value.

## How do I install @agboss/langfuse and trace an application?

`@agboss/langfuse` installs from npm next to `@agboss/core`. A `new LangfuseTracer({ … })` passed as
`tracerProvider` to `createApp` traces every execution of the application; `result.traceUrl` links the
conversation when a project id is given, and `app.close()` flushes the tracer and shuts it down,
because the application owns it.

```bash
npm install @agboss/langfuse
```

```ts
import { createApp } from "@agboss/core";
import { LangfuseTracer } from "@agboss/langfuse";

const app = await createApp(SupportApplication, {
  tracerProvider: new LangfuseTracer({
    publicKey: "pk-lf-…",
    secretKey: "sk-lf-…", // the project's keys; `fromEnv()` below reads them from variables
    baseUrl: "https://langfuse.example.com", // your self-hosted server, or https://cloud.langfuse.com
    projectId: "my-project", // optional: ExecutionOutput.traceUrl links the conversation
  }),
});

const result = await app.execute(SupportStart, { text: "hello" }, { tenant: { tenantId: "acme" } });
result.traceUrl; // https://langfuse.example.com/project/my-project/sessions/<threadId>
await app.close(); // flushes the tracer and shuts it down: the application owns it
```

### How do I configure LangfuseTracer from environment variables?

`LangfuseTracer.fromEnv()` from `@agboss/langfuse` reads `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`,
`LANGFUSE_BASE_URL` (and `LANGFUSE_PROJECT_ID`) and returns `undefined` when the first three are not
all set. Use it in a project whose lint rule `agboss/no-process-env` refuses a raw `process.env`; the
AGBoss core itself reads none of these variables.

## What do the spans exported by @agboss/langfuse contain?

The spans `@agboss/langfuse` exports carry `input.value` and `output.value` (masked), `session.id` (the
thread), `gen_ai.*` attributes for model calls and `agboss.*` attributes for the workflow, its chain and
the run. The provider is isolated: the process's global OpenTelemetry is not touched.

## Which @agboss/core version does @agboss/langfuse need?

`@agboss/langfuse` has the same version as `@agboss/core` and takes it as a peer dependency: version
0.1.4 asks for `@agboss/core` `^0.1.4` and `@opentelemetry/api` `^1.9.0`, and runs on Node.js 22.16 or
newer, as its [`package.json`](https://github.com/agbossjs/agboss/blob/v0.1.4/packages/agboss-langfuse/package.json)
declares.

## Which licence covers @agboss/langfuse?

`@agboss/langfuse` is licensed under the Apache License 2.0, like the rest of AGBoss. The full terms are
in [`LICENSE`](https://github.com/agbossjs/agboss/blob/v0.1.4/LICENSE) and the attribution notices in
[`NOTICE`](https://github.com/agbossjs/agboss/blob/v0.1.4/NOTICE), both shipped in the npm package.
