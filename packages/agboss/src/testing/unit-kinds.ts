import { ComponentKind } from "../flow/runtime/records.js";

/**
 * How each of the 41 component kinds is tested atomically (#996, #1453 decisions 32 and 43): the
 * one place that says which runner a kind has. A kind with no runner and no reason is a kind nobody
 * can test at `$0`, so a new `ComponentKind` that is not classified here fails
 * `tests/testing/unit-kinds.test.ts`.
 */
export enum AtomicTest {
  /** `testUnit(Class)`: a runner of its kind (a call, or its one method through `run`). */
  Unit = "testUnit",
  /** `testService(Class)`: the instance on a container of its own, its methods through `run`. */
  Service = "testService",
  /** `testAgent(Class)`: one agent, no workflow. */
  Agent = "testAgent",
  /** `testWith(App)` / `testModule`: a part of the application the runner assembles. */
  Application = "testWith",
  /** Declared data and nothing that runs: a policy, a storage, a mesh; checked by `agboss check`. */
  Declarative = "declarative",
}

export const ATOMIC_TEST_OF: Readonly<Record<ComponentKind, AtomicTest>> = {
  [ComponentKind.Application]: AtomicTest.Application,
  [ComponentKind.Workflow]: AtomicTest.Application,
  [ComponentKind.WorkflowStart]: AtomicTest.Application,
  [ComponentKind.WorkflowFinish]: AtomicTest.Application,
  [ComponentKind.Agent]: AtomicTest.Agent,
  [ComponentKind.Action]: AtomicTest.Unit,
  [ComponentKind.Router]: AtomicTest.Unit,
  [ComponentKind.Arbiter]: AtomicTest.Unit,
  [ComponentKind.Tool]: AtomicTest.Unit,
  [ComponentKind.ToolInterceptor]: AtomicTest.Unit,
  [ComponentKind.ToolApproval]: AtomicTest.Unit,
  [ComponentKind.ExternalTask]: AtomicTest.Unit,
  [ComponentKind.Channel]: AtomicTest.Unit,
  [ComponentKind.ChannelSelector]: AtomicTest.Unit,
  [ComponentKind.WorkingCalendar]: AtomicTest.Unit,
  [ComponentKind.ChannelListener]: AtomicTest.Service,
  [ComponentKind.ChannelInterpreter]: AtomicTest.Unit,
  [ComponentKind.Memory]: AtomicTest.Unit,
  [ComponentKind.Rag]: AtomicTest.Unit,
  [ComponentKind.RagReranker]: AtomicTest.Unit,
  [ComponentKind.Guardrail]: AtomicTest.Unit,
  [ComponentKind.Injectable]: AtomicTest.Service,
  [ComponentKind.PiiPolicy]: AtomicTest.Unit,
  [ComponentKind.FilePolicy]: AtomicTest.Declarative,
  [ComponentKind.FileRedactor]: AtomicTest.Unit,
  [ComponentKind.FileTranscriber]: AtomicTest.Unit,
  [ComponentKind.Judge]: AtomicTest.Unit,
  [ComponentKind.EvalSuite]: AtomicTest.Application,
  [ComponentKind.Budget]: AtomicTest.Unit,
  [ComponentKind.ModelProvider]: AtomicTest.Unit,
  [ComponentKind.DatabaseStorage]: AtomicTest.Declarative,
  [ComponentKind.ClusterStorage]: AtomicTest.Declarative,
  [ComponentKind.ObjectStorage]: AtomicTest.Declarative,
  [ComponentKind.Mesh]: AtomicTest.Declarative,
  [ComponentKind.HttpAuthenticator]: AtomicTest.Unit,
  [ComponentKind.ControlPlaneAuthenticator]: AtomicTest.Unit,
  [ComponentKind.Observer]: AtomicTest.Service,
  [ComponentKind.HealthCheck]: AtomicTest.Unit,
  [ComponentKind.Schedule]: AtomicTest.Unit,
  [ComponentKind.McpServer]: AtomicTest.Application,
  [ComponentKind.McpEndpoint]: AtomicTest.Application,
  [ComponentKind.A2AAgent]: AtomicTest.Service,
  [ComponentKind.A2AEndpoint]: AtomicTest.Application,
};
