import type {
  Response,
  ResponseOutputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import type { ResponseEventStream } from "../src/openai.ts";

// Hand-written in the shape of Responses API stream output. Not captured from live calls yet.

export const reasoningItem: ResponseOutputItem = {
  type: "reasoning",
  id: "rs_1",
  summary: [],
  encrypted_content: "gAAAAB-encrypted-reasoning",
};

export function messageItem(text: string): ResponseOutputItem {
  return {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

export function functionCallItem(callId: string, name: string, args: string): ResponseOutputItem {
  return {
    type: "function_call",
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: args,
    status: "completed",
  };
}

export const refusalItem: ResponseOutputItem = {
  type: "message",
  id: "msg_2",
  role: "assistant",
  status: "completed",
  content: [{ type: "refusal", refusal: "I can't help with that." }],
};

interface ResponseShape {
  readonly status?: Response["status"];
  readonly output: ResponseOutputItem[];
  readonly incompleteReason?: "max_output_tokens" | "content_filter";
  readonly errorMessage?: string;
}

export function makeResponse(shape: ResponseShape): Response {
  const outputText = shape.output
    .flatMap((item) => (item.type === "message" ? item.content : []))
    .map((part) => (part.type === "output_text" ? part.text : ""))
    .join("");
  return {
    id: "resp_1",
    object: "response",
    created_at: 0,
    model: "gpt-6.2-astra",
    status: shape.status ?? "completed",
    output: shape.output,
    output_text: outputText,
    incomplete_details: shape.incompleteReason ? { reason: shape.incompleteReason } : null,
    error: shape.errorMessage ? { code: "server_error", message: shape.errorMessage } : null,
    usage: {
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 80, cache_write_tokens: 0 },
      output_tokens: 30,
      output_tokens_details: { reasoning_tokens: 10 },
      total_tokens: 150,
    },
  } as unknown as Response;
}

export function textDeltas(...deltas: string[]): ResponseStreamEvent[] {
  return deltas.map(
    (delta, index) =>
      ({
        type: "response.output_text.delta",
        delta,
        item_id: "msg_1",
        output_index: 1,
        content_index: 0,
        logprobs: [],
        sequence_number: index,
      }) as ResponseStreamEvent,
  );
}

export function fakeStream(events: ResponseStreamEvent[], response: Response): ResponseEventStream {
  return {
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
    finalResponse: async () => response,
  };
}
