import { camelOf, namesOf, type Names } from "./names.js";
import { render, vars, type McpSpec } from "./plan.js";
import type { FileToWrite } from "./write.js";

export interface McpParts {
  readonly files: FileToWrite[];
  /** the server class and its module (without .js), relative to the workflow folder */
  readonly server: string;
  readonly serverModule: string;
  /** the MCP tool class and its module */
  readonly tool: string;
  readonly toolModule: string;
  /** The test of the tool through an agent that has it, by that agent's class and module. */
  readonly agentTest: (agent: string, agentFrom: string) => FileToWrite;
}

const FILESYSTEM_TYPES = {
  input: "FileReadDto",
  output: "FileContentDto",
  dtoImports:
    'import { FileContentDto } from "../dto/file-content.dto.js";\nimport { FileReadDto } from "../dto/file-read.dto.js";',
};
const COMMAND_TYPES = {
  input: "NoInputDto",
  output: "PlainTextDto",
  dtoImports: 'import { NoInputDto, PlainTextDto } from "@agboss/core/dto";',
};

/** The test of an MCP tool through an agent that has it: the server is a stub, the call is scripted. */
function mcpToolTest(
  dir: string,
  of: { n: Names; tool: Names; serverTool: string; filesystem: boolean },
  agent: string,
  agentFrom: string,
): FileToWrite {
  return {
    path: `${dir}/mcp/${of.tool.kebab}.mcp-tool.test.ts`,
    content: render("mcp/tool.test.ts.tmpl", {
      ...vars(of.tool),
      serverPascal: of.n.pascal,
      serverKebab: of.n.kebab,
      serverTool: of.serverTool,
      agent,
      agentFrom,
      answer: of.filesystem ? '{ content: "hello" }' : '{ text: "ok" }',
      input: of.filesystem ? '{ path: "/tmp/hello.txt" }' : "{}",
    }),
  };
}

/** An MCP server (`<name>.mcp-server.ts`) and one MCP tool calling it (`<tool>.mcp-tool.ts`). */
export function mcpFiles(dir: string, mcp: Exclude<McpSpec, { kind: "none" }>): McpParts {
  const n = namesOf(mcp.name);
  const filesystem = mcp.kind === "filesystem";
  const tool = namesOf(filesystem ? `read ${mcp.name}` : `${mcp.name} ${mcp.tool}`);
  const serverTool = filesystem ? "read_text_file" : mcp.tool;
  const serverFile = filesystem
    ? render("mcp/filesystem.server.ts.tmpl", { ...vars(n), dir: mcp.dir })
    : render("mcp/command.server.ts.tmpl", { ...vars(n), command: mcp.command, serverTool });
  const description = filesystem
    ? `Read a text file in ${mcp.dir} (absolute path).`
    : `${tool.title} (TODO: say what it does)`;
  const reason = filesystem
    ? "it only reads a file; a repeat reads it again — an MCP server counts as outside the run until it declares what it does"
    : "a call of an MCP server may repeat after a takeover: say why that is acceptable, or key the call";
  const toolFile = render("mcp/tool.mcp.ts.tmpl", {
    ...vars(tool),
    ...(filesystem ? FILESYSTEM_TYPES : COMMAND_TYPES),
    serverPascal: n.pascal,
    serverCamel: camelOf(n),
    serverKebab: n.kebab,
    serverTool,
    description,
    reason,
  });
  return {
    agentTest: (agent: string, agentFrom: string): FileToWrite =>
      mcpToolTest(dir, { n, tool, serverTool, filesystem }, agent, agentFrom),
    files: [
      { path: `${dir}/mcp/${n.kebab}.mcp-server.ts`, content: serverFile },
      { path: `${dir}/mcp/${tool.kebab}.mcp-tool.ts`, content: toolFile },
      ...(filesystem
        ? [
            {
              path: `${dir}/dto/file-read.dto.ts`,
              content: render("mcp/file-read.dto.ts.tmpl", { dir: mcp.dir }),
            },
            {
              path: `${dir}/dto/file-content.dto.ts`,
              content: render("mcp/file-content.dto.ts.tmpl", {}),
            },
          ]
        : []),
    ],
    server: `${n.pascal}Server`,
    serverModule: `mcp/${n.kebab}.mcp-server`,
    tool: `${tool.pascal}Tool`,
    toolModule: `mcp/${tool.kebab}.mcp-tool`,
  };
}

/** A knowledge base and the folder it indexes: `<name>-rag`, class `<Name>Rag`, `rag/<name>.rag.ts`. */
export function ragFiles(
  dir: string,
  rag: { readonly name: Names; readonly folder: string },
): { files: FileToWrite[]; knowledge: string } {
  const n = rag.name;
  const variables = { ...vars(n), folder: rag.folder };
  return {
    files: [
      { path: `${dir}/rag/${n.kebab}.rag.ts`, content: render("rag/knowledge.ts.tmpl", variables) },
      {
        path: `${dir}/rag/${n.kebab}.rag.test.ts`,
        content: render("rag/knowledge.test.ts.tmpl", variables),
      },
      { path: `${rag.folder}/README.md`, content: render("rag/note.md.tmpl", variables) },
    ],
    knowledge: `${n.pascal}Rag`,
  };
}
