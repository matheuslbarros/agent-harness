import { FakeProvider, runTurn, Session } from "@harness/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readTools } from "../src/read-tools.ts";
import { createToolSet } from "../src/runner.ts";
import { createToolContext } from "../src/tool.ts";
import type { Workspace } from "../src/workspace.ts";
import { makeWorkspace } from "./helpers.ts";

let workspace: Workspace;
let cleanup: () => Promise<void>;
beforeAll(async () => {
  ({ workspace, cleanup } = await makeWorkspace({ "notes.md": "The answer is 42.\n" }));
});
afterAll(() => cleanup());

it("runs a read_file call inside a real session loop", async () => {
  const provider = new FakeProvider([
    {
      calls: [
        { id: "c1", name: "read_file", input: { path: "notes.md", offset: null, limit: null } },
      ],
    },
    (request) => {
      const last = request.history.at(-1);
      const output = last?.type === "tool_results" ? last.results[0]?.output : "";
      return { text: output?.includes("42") ? "It says 42." : "I couldn't read it." };
    },
  ]);
  const tools = createToolSet(readTools(), createToolContext(workspace));
  const session = new Session({
    provider,
    systemPrompt: "test",
    tools: tools.specs,
    executeTools: tools.execute,
  });

  const stop = await runTurn(session, "What does notes.md say?");

  expect(stop).toBe("done");
  expect(provider.requests[0]?.tools.map((tool) => tool.name)).toEqual([
    "read_file",
    "ls",
    "glob",
    "grep",
  ]);
  expect(session.items.at(-1)).toMatchObject({ type: "assistant", text: "It says 42." });
});
