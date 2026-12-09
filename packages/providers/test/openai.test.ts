import {
  type Item,
  type ModelRequest,
  ProviderMismatchError,
  runTurn,
  Session,
  type ToolResult,
} from "@harness/core";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import { describe, expect, it } from "vitest";
import { OpenAIProvider, OpenAIResponseError, toInput } from "../src/openai.ts";
import {
  fakeStream,
  functionCallItem,
  makeResponse,
  messageItem,
  reasoningItem,
  refusalItem,
  textDeltas,
} from "./openai-fixtures.ts";

type Stream = ReturnType<typeof fakeStream>;

function createProvider(streams: Stream[], options: { maxOutputTokens?: number } = {}) {
  const sent: ResponseCreateParamsStreaming[] = [];
  const provider = new OpenAIProvider({
    ...options,
    openStream: (params) => {
      sent.push(params);
      const next = streams.shift();
      if (next === undefined) {
        throw new Error("No more recorded streams.");
      }
      return next;
    },
  });
  return { provider, sent };
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    system: "You are a test agent.",
    tools: [],
    history: [{ type: "user", text: "Hi" }],
    effort: "high",
    onText: () => {},
    ...overrides,
  };
}

const readFileSpec = {
  name: "read_file",
  description: "Read a file",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
};

describe("OpenAIProvider", () => {
  it("turns on server-side compaction and a prompt cache key", () => {
    const on = new OpenAIProvider({
      promptCacheKey: "k1",
      openStream: () => {
        throw new Error("unused");
      },
    });
    expect(on.buildParams(request())).toMatchObject({
      prompt_cache_key: "k1",
      context_management: [{ type: "compaction", compact_threshold: 150_000 }],
    });
    const off = new OpenAIProvider({
      compactThreshold: null,
      openStream: () => {
        throw new Error("unused");
      },
    });
    expect(off.buildParams(request())).not.toHaveProperty("context_management");
  });

  it("drops input before the latest compaction item and reports the compaction", async () => {
    const compaction = { id: "cmp_1", type: "compaction", encrypted_content: "opaque" } as const;
    const history: Item[] = [
      { type: "user", text: "old question" },
      {
        type: "assistant",
        text: "",
        calls: [],
        raw: { provider: "openai", items: [compaction, messageItem("Sure.")] },
      },
      { type: "user", text: "next" },
    ];
    const input = toInput(history);
    expect(input[0]).toMatchObject({ type: "compaction", encrypted_content: "opaque" });
    expect(input.at(-1)).toEqual({ type: "message", role: "user", content: "next" });
    expect(input).toHaveLength(3);

    const response = makeResponse({ output: [compaction as never, messageItem("Hi")] });
    const { provider } = createProvider([fakeStream([], response)]);
    expect((await provider.complete(request())).compacted).toBe(true);
  });

  it("sends a stateless request with encrypted reasoning, effort and strict tools", async () => {
    const response = makeResponse({ output: [messageItem("Hello")] });
    const { provider, sent } = createProvider([fakeStream([], response)], { maxOutputTokens: 500 });

    await provider.complete(request({ tools: [readFileSpec], effort: "low" }));

    expect(sent[0]).toMatchObject({
      model: "gpt-6.2-astra",
      instructions: "You are a test agent.",
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "low" },
      max_output_tokens: 500,
      input: [{ type: "message", role: "user", content: "Hi" }],
      tools: [
        {
          type: "function",
          name: "read_file",
          description: "Read a file",
          parameters: readFileSpec.inputSchema,
          strict: true,
        },
      ],
    });
  });

  it("leaves tools out when the session has none", async () => {
    const response = makeResponse({ output: [messageItem("Hello")] });
    const { provider, sent } = createProvider([fakeStream([], response)]);

    await provider.complete(request());

    expect(sent[0]).not.toHaveProperty("tools");
  });

  it("streams text deltas and ends with done", async () => {
    const response = makeResponse({ output: [reasoningItem, messageItem("Hello there")] });
    const { provider } = createProvider([fakeStream(textDeltas("Hello", " there"), response)]);
    const deltas: string[] = [];

    const turn = await provider.complete(request({ onText: (delta) => deltas.push(delta) }));

    expect(deltas).toEqual(["Hello", " there"]);
    expect(turn.text).toBe("Hello there");
    expect(turn.stop).toBe("done");
    expect(turn.calls).toEqual([]);
    expect(turn.usage).toEqual({ input: 120, output: 30, cached: 80 });
  });

  it("maps function calls to tool calls and keeps every output item for replay", async () => {
    const output = [
      reasoningItem,
      functionCallItem("call_1", "read_file", '{"path":"README.md"}'),
      functionCallItem("call_2", "read_file", '{"path":"package.json"}'),
    ];
    const { provider } = createProvider([fakeStream([], makeResponse({ output }))]);

    const turn = await provider.complete(request());

    expect(turn.stop).toBe("tool_calls");
    expect(turn.calls).toEqual([
      { id: "call_1", name: "read_file", input: { path: "README.md" } },
      { id: "call_2", name: "read_file", input: { path: "package.json" } },
    ]);
    expect(turn.raw).toEqual({ provider: "openai", items: output });
  });

  it("passes arguments that aren't valid JSON through as a string", async () => {
    const output = [functionCallItem("call_1", "read_file", '{"path": ')];
    const { provider } = createProvider([fakeStream([], makeResponse({ output }))]);

    const turn = await provider.complete(request());

    expect(turn.calls[0]?.input).toBe('{"path": ');
  });

  it("maps the output token limit to truncated", async () => {
    const response = makeResponse({
      status: "incomplete",
      incompleteReason: "max_output_tokens",
      output: [messageItem("Half an ans")],
    });
    const { provider } = createProvider([fakeStream([], response)]);

    expect((await provider.complete(request())).stop).toBe("truncated");
  });

  it("maps the content filter and refusal parts to refused", async () => {
    const filtered = makeResponse({
      status: "incomplete",
      incompleteReason: "content_filter",
      output: [],
    });
    const refusal = makeResponse({ output: [refusalItem] });
    const { provider } = createProvider([fakeStream([], filtered), fakeStream([], refusal)]);

    expect((await provider.complete(request())).stop).toBe("refused");
    expect((await provider.complete(request())).stop).toBe("refused");
  });

  it("throws when the response failed", async () => {
    const response = makeResponse({ status: "failed", output: [], errorMessage: "Server error" });
    const { provider } = createProvider([fakeStream([], response)]);

    await expect(provider.complete(request())).rejects.toThrow(OpenAIResponseError);
  });
});

describe("toInput", () => {
  it("replays assistant output unchanged and sends tool results by call id", () => {
    const call = functionCallItem("call_1", "read_file", '{"path":"README.md"}');
    const results: ToolResult[] = [
      { callId: "call_1", output: "# Title", isError: false },
      { callId: "call_2", output: "No such file", isError: true },
    ];
    const history: Item[] = [
      { type: "user", text: "Read it" },
      {
        type: "assistant",
        text: "",
        calls: [],
        raw: { provider: "openai", items: [reasoningItem, call] },
      },
      { type: "tool_results", results },
    ];

    expect(toInput(history)).toEqual([
      { type: "message", role: "user", content: "Read it" },
      expect.objectContaining({
        type: "reasoning",
        encrypted_content: "gAAAAB-encrypted-reasoning",
      }),
      expect.objectContaining({ type: "function_call", call_id: "call_1", name: "read_file" }),
      { type: "function_call_output", call_id: "call_1", output: "# Title" },
      { type: "function_call_output", call_id: "call_2", output: "Error: No such file" },
    ]);
  });

  it("rejects assistant items from another provider", () => {
    const history: Item[] = [
      { type: "assistant", text: "", calls: [], raw: { provider: "anthropic", items: [] } },
    ];

    expect(() => toInput(history)).toThrow(ProviderMismatchError);
  });
});

describe("runTurn with the OpenAI provider", () => {
  it("runs a tool round trip and replays the first turn on the second call", async () => {
    const firstOutput = [
      reasoningItem,
      functionCallItem("call_1", "read_file", '{"path":"a.txt"}'),
    ];
    const { provider, sent } = createProvider([
      fakeStream([], makeResponse({ output: firstOutput })),
      fakeStream(textDeltas("It says hi."), makeResponse({ output: [messageItem("It says hi.")] })),
    ]);
    const session = new Session({
      provider,
      systemPrompt: "You are a test agent.",
      tools: [readFileSpec],
      executeTools: async (calls) =>
        calls.map((call) => ({ callId: call.id, output: "hi", isError: false })),
    });

    const stop = await runTurn(session, "What does a.txt say?");

    expect(stop).toBe("done");
    expect(sent).toHaveLength(2);
    expect(sent[1]?.input).toEqual([
      { type: "message", role: "user", content: "What does a.txt say?" },
      expect.objectContaining({
        type: "reasoning",
        encrypted_content: "gAAAAB-encrypted-reasoning",
      }),
      expect.objectContaining({ type: "function_call", call_id: "call_1" }),
      { type: "function_call_output", call_id: "call_1", output: "hi" },
    ]);
  });
});
