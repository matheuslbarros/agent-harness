import type { HarnessEvent, Usage } from "@harness/core";

export type Write = (text: string) => void;

const NO_USAGE: Usage = { input: 0, output: 0, cached: 0 };

/** Turns loop events into terminal output. Usage is summed over every model call in a turn. */
export function createRenderer(write: Write): (event: HarnessEvent) => void {
  let turnUsage = NO_USAGE;

  return function render(event: HarnessEvent): void {
    switch (event.type) {
      case "text":
        write(event.delta);
        break;
      case "usage":
        turnUsage = addUsage(turnUsage, event.usage);
        break;
      case "tool_call":
        write(`\n→ ${event.call.name} ${JSON.stringify(event.call.input)}\n`);
        break;
      case "tool_result":
        if (event.result.isError) {
          write(`  ✗ ${firstLine(event.result.output)}\n`);
        }
        break;
      case "refusal":
        write("\n(The model declined to answer.)");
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

export function formatUsage(usage: Usage): string {
  const cached = usage.cached > 0 ? ` (${usage.cached} cached)` : "";
  return `[tokens: ${usage.input} in${cached}, ${usage.output} out]`;
}

function addUsage(a: Usage, b: Usage): Usage {
  return { input: a.input + b.input, output: a.output + b.output, cached: a.cached + b.cached };
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}
