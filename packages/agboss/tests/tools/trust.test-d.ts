import { describe, expectTypeOf, it } from "vitest";
import {
  AfterToolError,
  Tool,
  ToolCallDecision,
  ToolInterceptor,
  ToolRefusal,
  withToolGuide,
  type ToolErrorContext,
  type ToolErrorResult,
  type ToolHandler,
} from "../../src/index.js";
import { Text } from "../../src/dto/index.js";

class PathDto {
  @Text({ prompt: "a path" })
  path!: string;
}

class TextDto {
  @Text({ prompt: "the text" })
  text!: string;
}

/** #1527: the type pins of trusted guidance and a tool's links. */
describe("#1527: type pins", () => {
  it("execute may return or resolve a ToolRefusal beside its output", () => {
    expectTypeOf<ReturnType<ToolHandler<PathDto, TextDto>["execute"]>>().toEqualTypeOf<
      TextDto | ToolRefusal | Promise<TextDto | ToolRefusal>
    >();

    @Tool({
      name: "refusing-tool",
      description: "d",
      effect: "read-only",
      input: PathDto,
      output: TextDto,
    })
    class RefusingTool {
      execute({ path }: PathDto): Promise<TextDto | ToolRefusal> {
        return Promise.resolve(
          path === "" ? ToolRefusal.of({ reason: "no path" }) : { text: path },
        );
      }
    }
    expectTypeOf(RefusingTool).not.toBeAny();
  });

  it("withToolGuide keeps the output's own type", () => {
    expectTypeOf(withToolGuide(new TextDto(), "g")).toEqualTypeOf<TextDto>();
  });

  it("parameterPrompts takes the input's fields only: a typo does not compile", () => {
    @Tool({
      name: "prompted-tool",
      description: "d",
      effect: "read-only",
      input: PathDto,
      output: TextDto,
      parameterPrompts: { path: "inside the workspace" },
    })
    class PromptedTool {
      execute({ path }: PathDto): TextDto {
        return { text: path };
      }
    }

    @Tool({
      name: "typo-tool",
      description: "d",
      effect: "read-only",
      input: PathDto,
      output: TextDto,
      // @ts-expect-error -- `pth` is no field of PathDto
      parameterPrompts: { pth: "inside the workspace" },
    })
    class TypoTool {
      execute({ path }: PathDto): TextDto {
        return { text: path };
      }
    }
    expectTypeOf([PromptedTool, TypoTool]).not.toBeAny();
  });

  it("preferInstead takes a class or a thunk of one, with a when", () => {
    @Tool({
      name: "linked-tool",
      description: "d",
      effect: "read-only",
      input: PathDto,
      output: TextDto,
      preferInstead: [{ tool: () => LinkedTool, when: "always" }],
    })
    class LinkedTool {
      execute({ path }: PathDto): TextDto {
        return { text: path };
      }
    }

    @Tool({
      name: "unlinked-tool",
      description: "d",
      effect: "read-only",
      input: PathDto,
      output: TextDto,
      // @ts-expect-error -- a link says when
      preferInstead: [{ tool: LinkedTool }],
    })
    class UnlinkedTool {
      execute({ path }: PathDto): TextDto {
        return { text: path };
      }
    }
    expectTypeOf(UnlinkedTool).not.toBeAny();
  });

  it("an @AfterToolError method reads the failure and gives a message or a block", () => {
    @Tool({
      name: "target-tool",
      description: "d",
      effect: "read-only",
      input: PathDto,
      output: TextDto,
    })
    class TargetTool {
      execute({ path }: PathDto): TextDto {
        return { text: path };
      }
    }

    @ToolInterceptor()
    class ErrorInterceptor {
      @AfterToolError(TargetTool)
      explain(error: ToolErrorContext): ToolErrorResult | ToolCallDecision {
        return error.isRemote ? ToolCallDecision.block("remote") : { message: error.message };
      }

      // @ts-expect-error -- an error hook gives a message, never a bare string
      @AfterToolError(TargetTool)
      wrong(): string {
        return "no";
      }
    }
    expectTypeOf(ErrorInterceptor).not.toBeAny();
    expectTypeOf<typeof ToolCallDecision.allow>().toBeCallableWith({ guide: "g" });
  });
});
