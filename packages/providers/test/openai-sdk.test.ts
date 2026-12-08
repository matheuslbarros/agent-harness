import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOpenAIProvider } from "../src/openai.ts";

// Runs the real SDK against a local server that streams Responses API events, to check the
// wiring between the adapter and the SDK's stream helper. No request leaves this machine.

const message = {
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "Hi there", annotations: [] }],
};

const baseResponse = {
  id: "resp_1",
  object: "response",
  created_at: 0,
  model: "gpt-6.2-astra",
  output: [],
  error: null,
  incomplete_details: null,
};

const events = [
  { type: "response.created", response: { ...baseResponse, status: "in_progress" } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { ...message, status: "in_progress", content: [] },
  },
  {
    type: "response.content_part.added",
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  },
  ...["Hi", " there"].map((delta) => ({
    type: "response.output_text.delta",
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta,
    logprobs: [],
  })),
  {
    type: "response.output_text.done",
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    text: "Hi there",
    logprobs: [],
  },
  {
    type: "response.content_part.done",
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    part: message.content[0],
  },
  { type: "response.output_item.done", output_index: 0, item: message },
  {
    type: "response.completed",
    response: {
      ...baseResponse,
      status: "completed",
      output: [message],
      usage: {
        input_tokens: 12,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        output_tokens: 3,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 15,
      },
    },
  },
].map((event, index) => ({ ...event, sequence_number: index }));

let server: Server;
let baseURL: string;
const bodies: unknown[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe("createOpenAIProvider with the real SDK", () => {
  it("streams deltas and maps the completed response", async () => {
    const provider = createOpenAIProvider({ apiKey: "test-key", baseURL });
    const deltas: string[] = [];

    const turn = await provider.complete({
      system: "Be brief.",
      tools: [],
      history: [{ type: "user", text: "Hello" }],
      effort: "low",
      onText: (delta) => deltas.push(delta),
    });

    expect(deltas).toEqual(["Hi", " there"]);
    expect(turn).toMatchObject({ text: "Hi there", stop: "done", calls: [] });
    expect(turn.usage).toEqual({ input: 12, output: 3, cached: 0 });
    expect(bodies[0]).toMatchObject({ store: false, stream: true, instructions: "Be brief." });
  });
});
