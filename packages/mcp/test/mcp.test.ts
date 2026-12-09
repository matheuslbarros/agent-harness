import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolContext, createToolSet, type Workspace } from "@harness/tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectMcpServer, type McpConnection, toolName } from "../src/client.ts";
import { loadMcpConfig, type McpServerConfig } from "../src/config.ts";

const server: McpServerConfig = {
  name: "fake",
  command: process.execPath,
  args: [join(import.meta.dirname, "fake-server.mjs")],
  env: {},
  source: "user",
};

describe("connectMcpServer", () => {
  let connection: McpConnection;
  beforeAll(async () => {
    connection = await connectMcpServer(server, { cwd: import.meta.dirname });
  });
  afterAll(() => connection.close());

  it("lists the server's tools under mcp__<server>__<tool>, sent non-strict", () => {
    expect(connection.tools.map((tool) => tool.name)).toEqual([
      "mcp__fake__add",
      "mcp__fake__fail",
    ]);
    const set = createToolSet(connection.tools, createToolContext({} as Workspace));
    expect(set.specs[0]).toMatchObject({
      name: "mcp__fake__add",
      strict: false,
      inputSchema: { type: "object", required: ["a", "b"] },
    });
    expect(set.specs[0]?.description).toMatch(/^Adds two numbers\.\n\(From the fake MCP server/);
  });

  it("asks before each call and returns the text", async () => {
    const asked: string[] = [];
    const set = createToolSet(connection.tools, createToolContext({} as Workspace), {
      approve: async (request) => {
        asked.push(request.summary);
        return "yes";
      },
    });
    const [sum, failed] = await set.execute(
      [
        { id: "1", name: "mcp__fake__add", input: { a: 2, b: 3 } },
        { id: "2", name: "mcp__fake__fail", input: {} },
      ],
      {} as never,
    );
    expect(sum).toEqual({ callId: "1", output: "5", isError: false });
    expect(failed).toEqual({ callId: "2", output: "It broke.", isError: true });
    expect(asked).toEqual(["Call add on the fake MCP server", "Call fail on the fake MCP server"]);
  });

  it("refuses calls when no one can approve them", async () => {
    const set = createToolSet(connection.tools, createToolContext({} as Workspace));
    const [result] = await set.execute(
      [{ id: "1", name: "mcp__fake__add", input: { a: 1, b: 1 } }],
      {} as never,
    );
    expect(result?.isError).toBe(true);
  });
});

it("reports a server that fails to start, with its stderr", async () => {
  await expect(
    connectMcpServer(
      { ...server, env: { FAKE_CRASH: "1" } },
      { cwd: import.meta.dirname, startTimeoutMs: 5_000 },
    ),
  ).rejects.toThrow(/Couldn't start the fake MCP server[\s\S]*boom: missing token/);
});

it("cleans tool names", () => {
  expect(toolName("git hub", "create.issue")).toBe("mcp__git_hub__create_issue");
  expect(toolName("s", "x".repeat(100))).toHaveLength(64);
});

describe("loadMcpConfig", () => {
  let base: string;
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "harness-mcp-"));
    await writeFile(
      join(base, "user.json"),
      JSON.stringify({ mcpServers: { a: { command: "a" }, b: { command: "b", args: ["--x"] } } }),
    );
    await writeFile(
      join(base, "project.json"),
      JSON.stringify({
        mcpServers: { a: { command: "a2", env: { K: "v" } }, b: { command: "b", disabled: true } },
      }),
    );
    await writeFile(join(base, "bad.json"), "{ nope");
  });
  afterAll(() => rm(base, { recursive: true, force: true }));

  it("merges files, lets later ones win or disable, and reports bad files", async () => {
    const { servers, problems } = await loadMcpConfig([
      { path: join(base, "user.json"), source: "user" },
      { path: join(base, "project.json"), source: "project" },
      { path: join(base, "bad.json"), source: "project" },
      { path: join(base, "missing.json"), source: "project" },
    ]);
    expect(servers).toEqual([
      { name: "a", command: "a2", args: [], env: { K: "v" }, source: "project" },
    ]);
    expect(problems).toHaveLength(1);
  });
});
