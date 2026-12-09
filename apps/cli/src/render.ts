import { styleText } from "node:util";
import type { HarnessEvent, Usage } from "@harness/core";
import { formatTodos, type Todo } from "@harness/tools";

export type Write = (text: string) => void;

const NO_USAGE: Usage = { input: 0, output: 0, cached: 0 };
const MAX_INPUT_CHARS = 160;

/** Turns loop events into terminal output. Usage is summed over every model call in a turn. */
export function createRenderer(
  write: Write,
  writeText: Write = write,
): (event: HarnessEvent) => void {
  let turnUsage = NO_USAGE;

  return function render(event: HarnessEvent): void {
    switch (event.type) {
      case "text":
        writeText(event.delta);
        break;
      case "usage":
        turnUsage = addUsage(turnUsage, event.usage);
        break;
      case "tool_call":
        write(`\n→ ${event.call.name} ${shorten(showInput(event.call.input), MAX_INPUT_CHARS)}\n`);
        break;
      case "tool_result":
        if (event.result.isError) {
          write(`  ✗ ${firstLine(event.result.output)}\n`);
        }
        break;
      case "refusal":
        write("\n(The model declined to answer.)");
        break;
      case "compacted":
        write("\n(Earlier context was summarized to make room.)\n");
        break;
      case "turn_end":
        if (event.stop === "truncated") {
          write("\n(The answer was cut off at the output limit.)");
        }
        write(`\n${formatUsage(turnUsage)}\n\n`);
        turnUsage = NO_USAGE;
        break;
    }
  };
}

/** One line per tool call or finish, so parallel helpers don't garble the chat with streamed text. */
export function renderSubagentEvent(label: string, event: HarnessEvent): string {
  const tag = styleText("dim", `  [${label}]`);
  switch (event.type) {
    case "tool_call":
      return `${tag} → ${event.call.name} ${shorten(showInput(event.call.input), 100)}\n`;
    case "tool_result":
      return event.result.isError ? `${tag}   ✗ ${firstLine(event.result.output)}\n` : "";
    case "turn_end":
      return `${tag} finished\n`;
    default:
      return "";
  }
}

/** A tool call's input without its null fields, which only mean "use the default". */
export function showInput(input: unknown): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return JSON.stringify(input) ?? "";
  }
  const shown = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null));
  return Object.keys(shown).length === 0 ? "" : JSON.stringify(shown);
}

export function formatUsage(usage: Usage): string {
  const cached = usage.cached > 0 ? ` (${usage.cached} cached)` : "";
  return `[tokens: ${usage.input} in${cached}, ${usage.output} out]`;
}

function addUsage(a: Usage, b: Usage): Usage {
  return { input: a.input + b.input, output: a.output + b.output, cached: a.cached + b.cached };
}

/** Prints the plan each time the agent changes it. */
export function renderTodos(todos: readonly Todo[]): string {
  if (todos.length === 0) return "\nPlan cleared.\n";
  return `\nPlan:\n${formatTodos(todos)
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")}\n`;
}

function shorten(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}
