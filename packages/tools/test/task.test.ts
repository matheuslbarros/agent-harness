import { FakeProvider, type ModelProvider, type ModelRequest } from "@harness/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readTools } from "../src/read-tools.ts";
import { createToolSet } from "../src/runner.ts";
import { createTaskTool, type SubagentDefinition } from "../src/task.ts";
import { createToolContext } from "../src/tool.ts";
import type { Workspace } from "../src/workspace.ts";
import { writeTools } from "../src/write-tools.ts";
import { makeWorkspace } from "./helpers.ts";

let workspace: Workspace;
let cleanup: () => Promise<void>;
beforeAll(async () => {
  ({ workspace, cleanup } = await makeWorkspace({ "notes.md": "The answer is 42.\n" }));
});
afterAll(() => cleanup());

const researcher: SubagentDefinition = {
  name: "researcher",
  description: "Reads things.",
  systemPrompt: "You research.",
  tools: ["read_file", "task"],
  effort: "low",
};

function taskSet(
  provider: ModelProvider,
  extra: Partial<Parameters<typeof createTaskTool>[0]> = {},
) {
  const tools = [...readTools(), ...writeTools()];
  const task = createTaskTool({
    agents: [researcher],
    tools,
    providerFor: () => provider,
    ...extra,
  });
  return createToolSet([...tools, task], createToolContext(workspace));
}

const call = (id: string, description: string) => ({
  id,
  name: "task",
  input: { agent: "researcher", description, prompt: "What does notes.md say?" },
});

describe("task tool", () => {
  it("runs a fresh session with only the named tools and returns only the final answer", async () => {
    const provider = new FakeProvider([
      {
        text: "Let me look.",
        calls: [
          { id: "r1", name: "read_file", input: { path: "notes.md", offset: null, limit: null } },
        ],
      },
      { text: "notes.md says the answer is 42 (line 1)." },
    ]);
    const events: string[] = [];
    const set = taskSet(provider, {
      onEvent: (label, event) => events.push(`${label} ${event.type}`),
    });
    const [result] = await set.execute([call("t1", "Read the notes")], {} as never);

    expect(result).toEqual({
      callId: "t1",
      output: "notes.md says the answer is 42 (line 1).",
      isError: false,
    });
    const first = provider.requests[0];
    expect(first?.system).toBe("You research.");
    expect(first?.effort).toBe("low");
    // One level deep: `task` is never offered to a subagent, even when its definition names it.
    expect(first?.tools.map((tool) => tool.name)).toEqual(["read_file"]);
    expect(first?.history).toEqual([{ type: "user", text: "What does notes.md say?" }]);
    expect(events).toContain("researcher #1: Read the notes tool_call");
    expect(events.at(-1)).toBe("researcher #1: Read the notes turn_end");
  });

  it("runs several calls at the same time", async () => {
    let active = 0;
    let most = 0;
    const slow: ModelProvider = {
      name: "fake",
      async complete(_request: ModelRequest) {
        active++;
        most = Math.max(most, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active--;
        return {
          text: "done",
          calls: [],
          stop: "done",
          raw: { provider: "fake", items: [] },
          usage: { input: 1, output: 1, cached: 0 },
        };
      },
    };
    const results = await taskSet(slow).execute(
      [call("a", "One"), call("b", "Two"), call("c", "Three")],
      {} as never,
    );
    expect(results.map((result) => result.output)).toEqual(["done", "done", "done"]);
    expect(most).toBe(3);
  });

  it("turns a subagent failure into a tool error", async () => {
    const [result] = await taskSet(new FakeProvider([])).execute([call("t1", "Fail")], {} as never);
    expect(result?.isError).toBe(true);
    expect(result?.output).toMatch(/^The researcher agent stopped with an error:/);
  });

  it("refuses an unknown agent through the schema", async () => {
    const [result] = await taskSet(new FakeProvider([])).execute(
      [{ id: "x", name: "task", input: { agent: "hacker", description: "d", prompt: "p" } }],
      {} as never,
    );
    expect(result?.output).toMatch(/^Invalid input for task/);
  });
});
