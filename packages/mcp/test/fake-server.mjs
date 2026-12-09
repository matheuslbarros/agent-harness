// A tiny MCP server over stdio, written by hand so the test needs no server SDK.
import { createInterface } from "node:readline";

const tools = [
  {
    name: "add",
    description: "Adds two numbers.",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
  { name: "fail", description: "Always fails.", inputSchema: { type: "object", properties: {} } },
];

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

process.stderr.write("fake server starting\n");
if (process.env.FAKE_CRASH === "1") {
  process.stderr.write("boom: missing token\n");
  process.exit(1);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  switch (message.method) {
    case "initialize":
      send({
        id: message.id,
        result: {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1.0.0" },
        },
      });
      break;
    case "tools/list":
      send({ id: message.id, result: { tools } });
      break;
    case "tools/call": {
      const { name, arguments: args } = message.params;
      if (name === "add") {
        send({
          id: message.id,
          result: { content: [{ type: "text", text: String(args.a + args.b) }] },
        });
      } else {
        send({
          id: message.id,
          result: { content: [{ type: "text", text: "It broke." }], isError: true },
        });
      }
      break;
    }
    default:
      send({
        id: message.id,
        error: { code: -32601, message: `Unknown method ${message.method}` },
      });
  }
});
