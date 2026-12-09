import { describe, expect, it } from "vitest";
import { FileTracker } from "../src/file-tracker.ts";
import { createToolSet } from "../src/runner.ts";
import { createWriteTodosTool, type Todo, TodoList } from "../src/todos.ts";
import { toToolSpec } from "../src/tool.ts";
import type { Workspace } from "../src/workspace.ts";

const context = { workspace: {} as Workspace, files: new FileTracker() };

describe("write_todos", () => {
  it("replaces the list, tells listeners and shows progress to the model", async () => {
    const list = new TodoList();
    const seen: (readonly Todo[])[] = [];
    list.onChange((todos) => seen.push(todos));
    const tools = createToolSet([createWriteTodosTool(list)], context);

    const [result] = await tools.execute(
      [
        {
          id: "1",
          name: "write_todos",
          input: {
            todos: [
              { content: "Read the code", status: "completed" },
              { content: "Fix the bug", status: "in_progress" },
              { content: "Run the tests", status: "pending" },
            ],
          },
        },
      ],
      {} as never,
    );

    expect(result?.output).toBe(
      "Todo list updated (1 of 3 done):\n✓ Read the code\n▸ Fix the bug\n○ Run the tests",
    );
    expect(list.todos).toHaveLength(3);
    expect(seen).toHaveLength(1);
  });

  it("refuses two steps in progress at once and keeps the old list", async () => {
    const list = new TodoList();
    const tools = createToolSet([createWriteTodosTool(list)], context);
    const [result] = await tools.execute(
      [
        {
          id: "1",
          name: "write_todos",
          input: {
            todos: [
              { content: "a", status: "in_progress" },
              { content: "b", status: "in_progress" },
            ],
          },
        },
      ],
      {} as never,
    );
    expect(result).toMatchObject({
      isError: true,
      output: "Only one step can be in_progress, but 2 are.",
    });
    expect(list.todos).toEqual([]);
  });

  it("sends an array schema the strict modes accept", () => {
    const spec = toToolSpec(createWriteTodosTool(new TodoList()));
    expect(spec.inputSchema).toMatchObject({
      required: ["todos"],
      additionalProperties: false,
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            required: ["content", "status"],
            additionalProperties: false,
            properties: {
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
          },
        },
      },
    });
  });
});
