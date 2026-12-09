import { z } from "zod";
import { ToolError } from "./errors.ts";
import { defineTool, type Tool } from "./tool.ts";

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface Todo {
  readonly content: string;
  readonly status: TodoStatus;
}

export type TodoListener = (todos: readonly Todo[]) => void;

/** The agent's plan for the current session. The CLI listens to show it as it changes. */
export class TodoList {
  #todos: readonly Todo[] = [];
  readonly #listeners = new Set<TodoListener>();

  get todos(): readonly Todo[] {
    return this.#todos;
  }

  replace(todos: readonly Todo[]): void {
    this.#todos = Object.freeze(todos.map((todo) => Object.freeze({ ...todo })));
    for (const listener of this.#listeners) listener(this.#todos);
  }

  onChange(listener: TodoListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
}

const MARKS: Record<TodoStatus, string> = { completed: "✓", in_progress: "▸", pending: "○" };

export function formatTodos(todos: readonly Todo[]): string {
  return todos.map((todo) => `${MARKS[todo.status]} ${todo.content}`).join("\n");
}

/** write_todos replaces the whole list each time, which keeps the model's view and ours in step. */
export function createWriteTodosTool(list: TodoList): Tool {
  return defineTool({
    name: "write_todos",
    description:
      "Write your plan for a multi-step task as a todo list, and update it as you work. " +
      "Send the whole list every time. Mark a step in_progress before you start it and " +
      "completed as soon as it's done; keep only one step in_progress. Skip this for simple tasks.",
    input: z.object({
      todos: z
        .array(
          z.object({
            content: z.string().min(1).describe("The step, as a short instruction."),
            status: z.enum(["pending", "in_progress", "completed"]),
          }),
        )
        .max(30)
        .describe("Every step of the plan, in order."),
    }),
    async run(input) {
      const working = input.todos.filter((todo) => todo.status === "in_progress").length;
      if (working > 1) throw new ToolError(`Only one step can be in_progress, but ${working} are.`);
      list.replace(input.todos);
      if (input.todos.length === 0) return "The todo list is now empty.";
      const done = input.todos.filter((todo) => todo.status === "completed").length;
      return `Todo list updated (${done} of ${input.todos.length} done):\n${formatTodos(input.todos)}`;
    },
  });
}
