import { type ModelProvider, runTurn, Session, type StopReason } from "@harness/core";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../src/anthropic.ts";
import { OpenAIProvider } from "../src/openai.ts";
import * as claude from "./anthropic-fixtures.ts";
import * as gpt from "./openai-fixtures.ts";

// The same scenarios run against every provider, so the loop sees the same behavior from each.

interface ScriptedProvider {
  readonly provider: ModelProvider;
  /** The history each request sent, in the provider's own wire format. */
  readonly sentHistories: unknown[];
}

interface Contract {
  readonly name: string;
  text(text: string): unknown;
  toolCall(id: string, input: unknown): unknown;
  truncated(): unknown;
  refused(): unknown;
  create(streams: unknown[]): ScriptedProvider;
  /** True when a history holds the result for this call id. */
  sentResult(history: unknown, callId: string, output: string): boolean;
}

const openai: Contract = {
  name: "openai",
  text: (text) =>
    gpt.fakeStream(gpt.textDeltas(text), gpt.makeResponse({ output: [gpt.messageItem(text)] })),
  toolCall: (id, input) =>
    gpt.fakeStream(
      [],
      gpt.makeResponse({
        output: [gpt.reasoningItem, gpt.functionCallItem(id, "read_file", JSON.stringify(input))],
      }),
    ),
  truncated: () =>
    gpt.fakeStream(
      [],
      gpt.makeResponse({
        status: "incomplete",
        incompleteReason: "max_output_tokens",
        output: [gpt.messageItem("Cut")],
      }),
    ),
  refused: () => gpt.fakeStream([], gpt.makeResponse({ output: [gpt.refusalItem] })),
  create(streams) {
    const sentHistories: unknown[] = [];
    const provider = new OpenAIProvider({
      openStream: (params) => {
        sentHistories.push(params.input);
        return streams.shift() as ReturnType<typeof gpt.fakeStream>;
      },
    });
    return { provider, sentHistories };
  },
  sentResult: (history, callId, output) =>
    (history as { type: string; call_id?: string; output?: string }[]).some(
      (item) =>
        item.type === "function_call_output" && item.call_id === callId && item.output === output,
    ),
};

const anthropic: Contract = {
  name: "anthropic",
  text: (text) =>
    claude.fakeStream(
      claude.textDeltas(text),
      claude.makeMessage({ content: [claude.textBlock(text)], stopReason: "end_turn" }),
    ),
  toolCall: (id, input) =>
    claude.fakeStream(
      [],
      claude.makeMessage({
        content: [claude.thinkingBlock, claude.toolUseBlock(id, "read_file", input)],
        stopReason: "tool_use",
      }),
    ),
  truncated: () =>
    claude.fakeStream(
      [],
      claude.makeMessage({ content: [claude.textBlock("Cut")], stopReason: "max_tokens" }),
    ),
  refused: () => claude.fakeStream([], claude.makeMessage({ content: [], stopReason: "refusal" })),
  create(streams) {
    const sentHistories: unknown[] = [];
    const provider = new AnthropicProvider({
      openStream: (params) => {
        sentHistories.push(params.messages);
        return streams.shift() as ReturnType<typeof claude.fakeStream>;
      },
    });
    return { provider, sentHistories };
  },
  sentResult: (history, callId, output) =>
    (history as { content: unknown }[]).some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some(
          (block: { type: string; tool_use_id?: string; content?: string }) =>
            block.type === "tool_result" &&
            block.tool_use_id === callId &&
            block.content === output,
        ),
    ),
};

function createSession(scripted: ScriptedProvider, runTools = true) {
  const session = new Session({
    provider: scripted.provider,
    systemPrompt: "You are a test agent.",
    tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object" } }],
    executeTools: async (calls) =>
      calls.map((call) => ({
        callId: call.id,
        output: `contents of ${call.id}`,
        isError: !runTools,
      })),
  });
  const text: string[] = [];
  const stops: StopReason[] = [];
  session.events.on((event) => {
    if (event.type === "text") text.push(event.delta);
    if (event.type === "turn_end") stops.push(event.stop);
  });
  return { session, text, stops };
}

describe.each([openai, anthropic])("$name provider contract", (contract) => {
  it("streams a text answer and ends with done", async () => {
    const scripted = contract.create([contract.text("Hello")]);
    const { session, text } = createSession(scripted);

    expect(await runTurn(session, "Hi")).toBe("done");
    expect(text.join("")).toBe("Hello");
  });

  it("runs a tool call and sends its result back with the call id", async () => {
    const scripted = contract.create([
      contract.toolCall("call_1", { path: "a.txt" }),
      contract.text("Done"),
    ]);
    const { session } = createSession(scripted);

    expect(await runTurn(session, "Read a.txt")).toBe("done");
    expect(scripted.sentHistories).toHaveLength(2);
    expect(contract.sentResult(scripted.sentHistories[1], "call_1", "contents of call_1")).toBe(
      true,
    );
  });

  it("returns truncated when the answer hits the output limit", async () => {
    const { session } = createSession(contract.create([contract.truncated()]));

    expect(await runTurn(session, "Write a lot")).toBe("truncated");
  });

  it("returns refused and keeps the refused turn out of the history", async () => {
    const { session } = createSession(contract.create([contract.refused()]));

    expect(await runTurn(session, "Something risky")).toBe("refused");
    expect(session.items.map((item) => item.type)).toEqual(["user"]);
  });

  it("replays the previous turn unchanged on the next turn", async () => {
    const scripted = contract.create([contract.text("First"), contract.text("Second")]);
    const { session } = createSession(scripted);

    await runTurn(session, "One");
    await runTurn(session, "Two");

    const second = scripted.sentHistories[1] as unknown[];
    const first = scripted.sentHistories[0] as unknown[];
    expect(second.slice(0, first.length)).toEqual(first);
    expect(second.length).toBeGreaterThan(first.length);
  });
});
