import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAnthropicProvider } from "../src/anthropic.ts";

// Runs the real SDK against a local server that streams Messages API events, to check the
// wiring between the adapter and the SDK's stream helper. No request leaves this machine.

const events = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 0 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " there" } },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 3 },
  },
  { type: "message_stop" },
];

let server: Server;
let baseURL: string;
const requests: { headers: IncomingHttpHeaders; body: unknown }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe("createAnthropicProvider with the real SDK", () => {
  it("streams deltas, maps the final message and sends the fallback beta", async () => {
    const provider = createAnthropicProvider({ apiKey: "test-key", baseURL });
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
    expect(requests[0]?.headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
    expect(requests[0]?.body).toMatchObject({
      model: "claude-opus-5-5",
      stream: true,
      fallbacks: "default",
      output_config: { effort: "low" },
    });
  });
});
