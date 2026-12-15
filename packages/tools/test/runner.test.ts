import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DuplicateToolError, ToolError } from "../src/errors.ts";
import { FileTracker } from "../src/file-tracker.ts";
import { createToolSet } from "../src/runner.ts";
import { defineTool, toToolSpec } from "../src/tool.ts";
import type { Workspace } from "../src/workspace.ts";

const context = { workspace: {} as Workspace, files: new FileTracker() };

const echo = defineTool({
  name: "echo",
  description: "Echo the text back.",
  input: z.object({
    text: z.string().min(1).describe("What to say."),
    times: z.int().min(1).max(3).nullable(),
  }),
  async run(input) {
    return input.text.repeat(input.times ?? 1);
  },
});

const broken = defineTool({
  name: "broken",
  description: "Always fails.",
  input: z.object({ expected: z.boolean() }),
  async run(input) {
    if (input.expected) throw new ToolError("This failure was expected.");
    throw new Error("disk on fire");
  },
});

describe("toToolSpec", () => {
  it("makes a strict-mode schema: every field required, no extra keys, no unsupported keywords", () => {
    expect(toToolSpec(echo)).toEqual({
      name: "echo",
      description: "Echo the text back.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "What to say." },
          times: { anyOf: [{ type: "integer" }, { type: "null" }] },
        },
        required: ["text", "times"],
        additionalProperties: false,
      },
    });
  });

  it("keeps a field that happens to be named like a dropped keyword", () => {
    const tool = defineTool({
      name: "t",
      description: "d",
      input: z.object({ pattern: z.string() }),
      async run() {
        return "";
      },
    });
    expect(toToolSpec(tool).inputSchema).toMatchObject({
      properties: { pattern: { type: "string" } },
    });
  });
});

describe("createToolSet", () => {
  const tools = createToolSet([echo, broken], context, { maxOutputChars: 10 });

  it("runs valid calls and keeps results in call order", async () => {
    const results = await tools.execute(
      [
        { id: "a", name: "echo", input: { text: "hi", times: 2 } },
        { id: "b", name: "echo", input: { text: "yo", times: null } },
      ],
      {} as never,
    );
    expect(results).toEqual([
      { callId: "a", output: "hihi", isError: false },
      { callId: "b", output: "yo", isError: false },
    ]);
  });

  it("rejects input that doesn't match the schema, without running the tool", async () => {
    const [result] = await tools.execute(
      [{ id: "a", name: "echo", input: { text: "" } }],
      {} as never,
    );
    expect(result?.isError).toBe(true);
    expect(result?.output).toMatch(/^Invalid input for echo:/);
    expect(result?.output).toMatch(/times/);
  });

  it("rejects input that arrived as a broken string", async () => {
    const [result] = await tools.execute(
      [{ id: "a", name: "echo", input: '{"text": "hi' }],
      {} as never,
    );
    expect(result?.isError).toBe(true);
  });

  it("answers an unknown tool with the list of real ones", async () => {
    const [result] = await tools.execute([{ id: "a", name: "nope", input: {} }], {} as never);
    expect(result).toEqual({
      callId: "a",
      output: 'There is no tool named "nope". Available tools: echo, broken.',
      isError: true,
    });
  });

  it("passes expected errors through and labels unexpected ones", async () => {
    const results = await tools.execute(
      [
        { id: "a", name: "broken", input: { expected: true } },
        { id: "b", name: "broken", input: { expected: false } },
      ],
      {} as never,
    );
    expect(results.map((r) => r.output)).toEqual([
      "This failure was expected.",
      "broken failed unexpectedly: disk on fire",
    ]);
  });

  it("cuts long output and says so", async () => {
    const [result] = await tools.execute(
      [{ id: "a", name: "echo", input: { text: "abcdefgh", times: 2 } }],
      {} as never,
    );
    expect(result?.output).toBe("abcdefghab\n[Output cut at 10 of 16 characters.]");
  });

  it("refuses two tools with the same name", () => {
    expect(() => createToolSet([echo, echo], context)).toThrow(DuplicateToolError);
  });
});

describe("allowed scopes", () => {
  const poke = defineTool({
    name: "poke",
    description: "Pokes a target.",
    access: "write",
    input: z.object({ target: z.string() }),
    approvalScope: (input) => input.target,
    async run(input) {
      return `poked ${input.target}`;
    },
  });

  it('lists every "always" answer and forgets them all on request', async () => {
    const answers: string[] = [];
    const tools = createToolSet([poke], context, {
      approve: async (request) => {
        answers.push(request.tool);
        return "always";
      },
    });
    expect(tools.allowed()).toEqual([]);
    await tools.execute([{ id: "1", name: "poke", input: { target: "a" } }], {} as never);
    await tools.execute([{ id: "2", name: "poke", input: { target: "a" } }], {} as never);
    await tools.execute([{ id: "3", name: "poke", input: { target: "b" } }], {} as never);
    expect(answers).toHaveLength(2);
    expect(tools.allowed()).toEqual([
      { tool: "poke", scope: "a" },
      { tool: "poke", scope: "b" },
    ]);

    expect(tools.forgetAllowed()).toBe(2);
    expect(tools.allowed()).toEqual([]);
    await tools.execute([{ id: "4", name: "poke", input: { target: "a" } }], {} as never);
    expect(answers).toHaveLength(3);
    expect(tools.forgetAllowed()).toBe(1);
  });
});
