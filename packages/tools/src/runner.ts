import type { ToolCall, ToolExecutor, ToolResult, ToolSpec } from "@harness/core";
import { z } from "zod";
import { DuplicateToolError, ToolError } from "./errors.ts";
import { type ChangePreview, type Tool, type ToolContext, toToolSpec } from "./tool.ts";

export interface ApprovalRequest extends ChangePreview {
  readonly tool: string;
}

/** "always" approves this tool for the rest of the session. */
export type ApprovalAnswer = "yes" | "no" | "always";

export type Approver = (request: ApprovalRequest) => Promise<ApprovalAnswer>;

export interface ToolSetOptions {
  /** Longer outputs are cut so one tool call can't flood the context. */
  readonly maxOutputChars?: number;
  /** Asks the user about write tools. Without it, every write is refused. */
  readonly approve?: Approver;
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
  const run: RunSettings = {
    byName,
    context,
    maxChars: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
    gate: createGate(options.approve),
  };

  async function execute(calls: readonly ToolCall[]): Promise<ToolResult[]> {
    return Promise.all(calls.map((call) => runCall(run, call)));
  }

  return { specs: tools.map(toToolSpec), execute };
}

interface RunSettings {
  readonly byName: ReadonlyMap<string, Tool>;
  readonly context: ToolContext;
  readonly maxChars: number;
  readonly gate: Gate;
}

type Gate = (tool: Tool, request: () => Promise<ChangePreview>) => Promise<string | null>;

/**
 * Asks about one write at a time, even when calls run in parallel, and remembers
 * "always" per tool. Returns null when the write may go ahead, or why it may not.
 */
function createGate(approve: Approver | undefined): Gate {
  const always = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();

  return async function gate(tool, request) {
    if (tool.access !== "write" || always.has(tool.name)) return null;
    if (approve === undefined)
      return `${tool.name} needs the user's approval, and there's no way to ask here.`;

    const turn = queue.then(async () => {
      if (always.has(tool.name)) return null;
      const answer = await approve({ tool: tool.name, ...(await request()) });
      if (answer === "always") always.add(tool.name);
      return answer === "no" ? "The user declined this change." : null;
    });
    queue = turn.catch(() => undefined);
    return turn;
  };
}

async function runCall(
  { byName, context, maxChars, gate }: RunSettings,
  call: ToolCall,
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
    const describe = tool.describe;
    const preview = async () =>
      describe === undefined
        ? { summary: `${call.name} ${JSON.stringify(call.input)}` }
        : describe(parsed.data, context);
    const refusal = await gate(tool, preview);
    if (refusal !== null) return failure(call, refusal);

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
