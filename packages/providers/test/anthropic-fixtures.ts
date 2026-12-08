import type {
  BetaContentBlock,
  BetaMessage,
  BetaRawMessageStreamEvent,
  BetaStopReason,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { MessageEventStream } from "../src/anthropic.ts";

// Hand-written in the shape of Messages API output. Not captured from live calls yet.

export const thinkingBlock = {
  type: "thinking",
  thinking: "",
  signature: "sig-abc123",
} as BetaContentBlock;

export function textBlock(text: string): BetaContentBlock {
  return { type: "text", text, citations: null } as BetaContentBlock;
}

export function toolUseBlock(id: string, name: string, input: unknown): BetaContentBlock {
  return { type: "tool_use", id, name, input } as BetaContentBlock;
}

interface MessageShape {
  readonly content: BetaContentBlock[];
  readonly stopReason: BetaStopReason;
}

export function makeMessage(shape: MessageShape): BetaMessage {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: shape.content,
    stop_reason: shape.stopReason,
    stop_sequence: null,
    stop_details: null,
    container: null,
    context_management: null,
    usage: {
      input_tokens: 40,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 60,
      output_tokens: 30,
    },
  } as unknown as BetaMessage;
}

export function textDeltas(...deltas: string[]): BetaRawMessageStreamEvent[] {
  return deltas.map(
    (text) =>
      ({
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text },
      }) as BetaRawMessageStreamEvent,
  );
}

export function fakeStream(
  events: BetaRawMessageStreamEvent[],
  message: BetaMessage,
): MessageEventStream {
  return {
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
    finalMessage: async () => message,
  };
}
