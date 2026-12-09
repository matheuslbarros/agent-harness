import type { Readable } from "node:stream";
import { defineTool, type Tool, ToolError } from "@harness/tools";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import type { McpServerConfig } from "./config.ts";

export interface McpConnection {
  readonly server: string;
  readonly tools: readonly Tool[];
  close(): Promise<void>;
}

export interface ConnectOptions {
  /** The folder a server starts in when its config gives none. */
  readonly cwd: string;
  /** How long to wait for a server to start and list its tools. Default 20 seconds. */
  readonly startTimeoutMs?: number;
}

const MAX_TOOL_NAME = 64;
const STDERR_LINES = 20;

/**
 * Starts one MCP server over stdio and wraps each of its tools as `mcp__<server>__<tool>`.
 * Every MCP tool asks for your approval before it runs, since the harness can't see what it does.
 */
export async function connectMcpServer(
  config: McpServerConfig,
  options: ConnectOptions,
): Promise<McpConnection> {
  const transport = new StdioClientTransport({
    command: config.command,
    args: [...config.args],
    // A small, safe set of variables (PATH, HOME...) plus the ones the config names; never all of ours.
    env: { ...getDefaultEnvironment(), ...config.env },
    cwd: config.cwd ?? options.cwd,
    stderr: "pipe",
  });
  const stderr = collectLines(transport.stderr as Readable | null);
  const client = new Client({ name: "agent-harness", version: "0.0.0" });

  try {
    const listed = await withTimeout(
      (async () => {
        await client.connect(transport);
        return client.listTools();
      })(),
      options.startTimeoutMs ?? 20_000,
      `${config.name} didn't start in time`,
    );
    const tools = listed.tools.map((tool) =>
      wrapTool(config.name, tool, async (args) =>
        client.callTool({ name: tool.name, arguments: args }),
      ),
    );
    return { server: config.name, tools, close: () => client.close() };
  } catch (error) {
    await client.close().catch(() => {});
    const detail = error instanceof Error ? error.message : String(error);
    const log = stderr().trim();
    throw new Error(
      `Couldn't start the ${config.name} MCP server: ${detail}${log === "" ? "" : `\n${log}`}`,
    );
  }
}

interface ListedTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema: Record<string, unknown>;
}

type CallResult = Awaited<ReturnType<Client["callTool"]>>;

export function wrapTool(
  server: string,
  tool: ListedTool,
  call: (args: Record<string, unknown>) => Promise<CallResult>,
): Tool {
  return defineTool({
    name: toolName(server, tool.name),
    description: `${tool.description ?? "(no description)"}\n(From the ${server} MCP server; the user approves each call.)`,
    inputSchema: { ...tool.inputSchema, type: "object" },
    // The server checks arguments against its own schema; here we only need an object.
    input: z.record(z.string(), z.unknown()),
    access: "write",
    describe: async (input) => ({
      summary: `Call ${tool.name} on the ${server} MCP server`,
      preview: JSON.stringify(input, null, 2),
    }),
    async run(input) {
      let result: CallResult;
      try {
        result = await call(input);
      } catch (error) {
        throw new ToolError(
          `${server} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const text = contentText(result);
      if (result.isError === true) throw new ToolError(text === "" ? `${tool.name} failed.` : text);
      return text === "" ? "(The tool returned nothing.)" : text;
    },
  });
}

/** Tool names must be short and plain on both APIs. */
export function toolName(server: string, tool: string): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, "_");
  return name.slice(0, MAX_TOOL_NAME);
}

function contentText(result: CallResult): string {
  const parts: string[] = [];
  const content = Array.isArray(result.content) ? result.content : [];
  for (const block of content as { type: string; [key: string]: unknown }[]) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (
      block.type === "resource" &&
      typeof (block.resource as { text?: unknown })?.text === "string"
    ) {
      parts.push((block.resource as { text: string }).text);
    } else parts.push(`[${block.type} content not shown]`);
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  return parts.join("\n");
}

function collectLines(stream: Readable | null): () => string {
  const lines: string[] = [];
  stream?.setEncoding("utf8");
  stream?.on("data", (chunk: string) => {
    lines.push(...chunk.split("\n").filter((line) => line.trim() !== ""));
    lines.splice(0, Math.max(0, lines.length - STDERR_LINES));
  });
  return () => lines.join("\n");
}

async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
