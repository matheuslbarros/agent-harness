import type { ToolCall, ToolExecutor, ToolResult, ToolSpec } from "@harness/core";
import { z } from "zod";
import { DuplicateToolError, ToolError } from "./errors.ts";
import { type Tool, type ToolContext, toToolSpec } from "./tool.ts";

export interface ToolSetOptions {
  /** Longer outputs are cut so one tool call can't flood the context. */
  readonly maxOutputChars?: number;
}

export interface ToolSet {
  readonly specs: readonly ToolSpec[];
  readonly execute: ToolExecutor;
}

const DEFAULT_MAX_OUTPUT_CHARS = 30_000;

/** Bundles tools into what a Session needs: specs for the model and a runner for its calls. */
export function createToolSet(
  tools: readonly Tool[],
  context: ToolContext,
  options: ToolSetOptions = {},
): ToolSet {
  const byName = new Map<string, Tool>();
  for (const tool of tools) {
    if (byName.has(tool.name)) throw new DuplicateToolError(tool.name);
    byName.set(tool.name, tool);
  }
  const maxChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  async function execute(calls: readonly ToolCall[]): Promise<ToolResult[]> {
    return Promise.all(calls.map((call) => runCall(byName, call, context, maxChars)));
  }

  return { specs: tools.map(toToolSpec), execute };
}

async function runCall(
  byName: ReadonlyMap<string, Tool>,
  call: ToolCall,
  context: ToolContext,
  maxChars: number,
): Promise<ToolResult> {
  const tool = byName.get(call.name);
  if (tool === undefined) {
    const known = [...byName.keys()].join(", ") || "none";
    return failure(call, `There is no tool named "${call.name}". Available tools: ${known}.`);
  }

  // Inputs can arrive cut short or malformed (for example with eager input streaming),
  // so nothing runs until the input matches the schema.
  const parsed = tool.input.safeParse(call.input);
  if (!parsed.success) {
    return failure(call, `Invalid input for ${call.name}:\n${z.prettifyError(parsed.error)}`);
  }

  try {
    const output = await tool.run(parsed.data, context);
    return { callId: call.id, output: limit(output, maxChars), isError: false };
  } catch (error) {
    if (error instanceof ToolError) return failure(call, error.message);
    const message = error instanceof Error ? error.message : String(error);
    return failure(call, `${call.name} failed unexpectedly: ${message}`);
  }
}

function failure(call: ToolCall, output: string): ToolResult {
  return { callId: call.id, output, isError: true };
}

function limit(output: string, maxChars: number): string {
  if (output.length <= maxChars) return output;
  return `${output.slice(0, maxChars)}\n[Output cut at ${maxChars} of ${output.length} characters.]`;
}
