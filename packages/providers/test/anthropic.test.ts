import type { BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { type Item, type ModelRequest, ProviderMismatchError } from "@harness/core";
import { describe, expect, it } from "vitest";
import { AnthropicProvider, toMessages } from "../src/anthropic.ts";
import {
  fakeStream,
  makeMessage,
  textBlock,
  textDeltas,
  thinkingBlock,
  toolUseBlock,
} from "./anthropic-fixtures.ts";

type Stream = ReturnType<typeof fakeStream>;

function createProvider(streams: Stream[]) {
  const sent: BetaMessageStreamParams[] = [];
  const provider = new AnthropicProvider({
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

describe("AnthropicProvider", () => {
  it("sends adaptive thinking, effort, caching, refusal fallbacks and strict tools", async () => {
    const message = makeMessage({ content: [textBlock("Hello")], stopReason: "end_turn" });
    const { provider, sent } = createProvider([fakeStream([], message)]);

    await provider.complete(request({ tools: [readFileSpec], effort: "low" }));

    expect(sent[0]).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 64_000,
      system: "You are a test agent.",
      messages: [{ role: "user", content: "Hi" }],
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
      cache_control: { type: "ephemeral" },
      betas: ["server-side-fallback-2026-07-01", "compact-2026-01-12"],
      fallbacks: "default",
      context_management: {
        edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 150_000 } }],
      },
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          input_schema: readFileSpec.inputSchema,
          strict: true,
          eager_input_streaming: true,
        },
      ],
    });
  });

  it("reports a compaction block and can turn compaction off", async () => {
    const compaction = { type: "compaction", content: "Summary so far." } as unknown as Parameters<
      typeof makeMessage
    >[0]["content"][number];
    const message = makeMessage({
      content: [compaction, textBlock("Hello")],
      stopReason: "end_turn",
    });
    const { provider } = createProvider([fakeStream([], message)]);
    const turn = await provider.complete(request());
    expect(turn.compacted).toBe(true);
    expect(turn.raw.items[0]).toEqual(compaction);

    const off = new AnthropicProvider({
      compactAt: null,
      openStream: () => fakeStream([], message),
    });
    const params = off.buildParams(request());
    expect(params).not.toHaveProperty("context_management");
    expect(params.betas).toEqual(["server-side-fallback-2026-07-01"]);
  });

  it("leaves tools out when the session has none", async () => {
    const message = makeMessage({ content: [textBlock("Hello")], stopReason: "end_turn" });
    const { provider, sent } = createProvider([fakeStream([], message)]);

    await provider.complete(request());

    expect(sent[0]).not.toHaveProperty("tools");
  });

  it("streams text deltas and counts cached input in the input total", async () => {
    const message = makeMessage({
      content: [thinkingBlock, textBlock("Hello there")],
      stopReason: "end_turn",
    });
    const { provider } = createProvider([fakeStream(textDeltas("Hello", " there"), message)]);
    const deltas: string[] = [];

    const turn = await provider.complete(request({ onText: (delta) => deltas.push(delta) }));

    expect(deltas).toEqual(["Hello", " there"]);
    expect(turn.text).toBe("Hello there");
    expect(turn.stop).toBe("done");
    expect(turn.usage).toEqual({ input: 120, output: 30, cached: 60 });
  });

  it("maps tool_use blocks to tool calls and keeps every block for replay", async () => {
    const content = [
      thinkingBlock,
      toolUseBlock("toolu_1", "read_file", { path: "README.md" }),
      toolUseBlock("toolu_2", "read_file", { path: "package.json" }),
    ];
    const { provider } = createProvider([
      fakeStream([], makeMessage({ content, stopReason: "tool_use" })),
    ]);

    const turn = await provider.complete(request());

    expect(turn.stop).toBe("tool_calls");
    expect(turn.calls).toEqual([
      { id: "toolu_1", name: "read_file", input: { path: "README.md" } },
      { id: "toolu_2", name: "read_file", input: { path: "package.json" } },
    ]);
    expect(turn.raw).toEqual({ provider: "anthropic", items: content });
  });

  it.each([
    ["max_tokens", "truncated"],
    ["model_context_window_exceeded", "truncated"],
    ["refusal", "refused"],
    ["pause_turn", "paused"],
    ["compaction", "paused"],
    ["stop_sequence", "done"],
  ] as const)("maps stop reason %s to %s", async (stopReason, expected) => {
    const message = makeMessage({ content: [textBlock("...")], stopReason });
    const { provider } = createProvider([fakeStream([], message)]);

    expect((await provider.complete(request())).stop).toBe(expected);
  });
});

describe("toMessages", () => {
  it("replays assistant blocks unchanged and sends all tool results in one user message", () => {
    const content = [thinkingBlock, toolUseBlock("toolu_1", "read_file", { path: "a" })];
    const history: Item[] = [
      { type: "user", text: "Read it" },
      { type: "assistant", text: "", calls: [], raw: { provider: "anthropic", items: content } },
      {
        type: "tool_results",
        results: [
          { callId: "toolu_1", output: "# Title", isError: false },
          { callId: "toolu_2", output: "No such file", isError: true },
        ],
      },
    ];

    expect(toMessages(history)).toEqual([
      { role: "user", content: "Read it" },
      { role: "assistant", content },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "# Title", is_error: false },
          { type: "tool_result", tool_use_id: "toolu_2", content: "No such file", is_error: true },
        ],
      },
    ]);
  });

  it("rejects assistant items from another provider", () => {
    const history: Item[] = [
      { type: "assistant", text: "", calls: [], raw: { provider: "openai", items: [] } },
    ];

    expect(() => toMessages(history)).toThrow(ProviderMismatchError);
  });
});
