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
  /**
   * Keeps an output that's over the limit somewhere the model can read it in parts, and
   * returns where. The model then gets a preview and that pointer instead of a cut output.
   */
  readonly saveOutput?: (call: ToolCall, output: string) => Promise<string>;
}

export interface ToolSet {
  readonly specs: readonly ToolSpec[];
  readonly execute: ToolExecutor;
  /** What the user allowed with "always" so far: a tool, or one scope of it (a command, a site). */
  readonly allowed: () => readonly AllowedScope[];
  /** Takes back every "always", so those calls ask again. Returns how many there were. */
  readonly forgetAllowed: () => number;
}

export interface AllowedScope {
  readonly tool: string;
  readonly scope: string;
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
  const always = new Map<string, AllowedScope>();
  const run: RunSettings = {
    byName,
    context,
    maxChars: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
    gate: createGate(options.approve, always),
    saveOutput: options.saveOutput,
  };

  async function execute(calls: readonly ToolCall[]): Promise<ToolResult[]> {
    return Promise.all(calls.map((call) => runCall(run, call)));
  }

  return {
    specs: tools.map(toToolSpec),
    execute,
    allowed: () => [...always.values()],
    forgetAllowed() {
      const count = always.size;
      always.clear();
      return count;
    },
  };
}

interface RunSettings {
  readonly byName: ReadonlyMap<string, Tool>;
  readonly context: ToolContext;
  readonly maxChars: number;
  readonly gate: Gate;
  readonly saveOutput: ((call: ToolCall, output: string) => Promise<string>) | undefined;
}

type Gate = (
  tool: Tool,
  scope: string | null,
  request: () => Promise<ChangePreview>,
) => Promise<string | null>;

/**
 * Asks about one call at a time, even when calls run in parallel, and remembers "always"
 * per scope (the tool, unless the tool names a narrower one). Returns null when the call
 * may go ahead, or why it may not.
 */
function createGate(approve: Approver | undefined, always: Map<string, AllowedScope>): Gate {
  let queue: Promise<unknown> = Promise.resolve();

  return async function gate(tool, scope, request) {
    if (scope === null) return null;
    const key = `${tool.name}\u0000${scope}`;
    if (always.has(key)) return null;
    if (approve === undefined)
      return `${tool.name} needs the user's approval, and there's no way to ask here.`;

    const turn = queue.then(async () => {
      if (always.has(key)) return null;
      const answer = await approve({ tool: tool.name, ...(await request()) });
      if (answer === "always") always.set(key, { tool: tool.name, scope });
      return answer === "no" ? "The user declined this." : null;
    });
    queue = turn.catch(() => undefined);
    return turn;
  };
}

async function runCall(settings: RunSettings, call: ToolCall): Promise<ToolResult> {
  const { byName, context, gate } = settings;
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
    const scope =
      tool.approvalScope !== undefined
        ? tool.approvalScope(parsed.data)
        : tool.access === "write"
          ? tool.name
          : null;
    const refusal = await gate(tool, scope, preview);
    if (refusal !== null) return failure(call, refusal);

    const output = await tool.run(parsed.data, context);
    return { callId: call.id, output: await limit(settings, call, output), isError: false };
  } catch (error) {
    if (error instanceof ToolError) return failure(call, error.message);
    const message = error instanceof Error ? error.message : String(error);
    return failure(call, `${call.name} failed unexpectedly: ${message}`);
  }
}

function failure(call: ToolCall, output: string): ToolResult {
  return { callId: call.id, output, isError: true };
}

const PREVIEW_CHARS = 2_000;

async function limit(settings: RunSettings, call: ToolCall, output: string): Promise<string> {
  const { maxChars, saveOutput } = settings;
  if (output.length <= maxChars) return output;
  if (saveOutput !== undefined) {
    try {
      const where = await saveOutput(call, output);
      return (
        `${output.slice(0, Math.min(PREVIEW_CHARS, maxChars))}\n\n` +
        `[This output is ${output.length} characters, too long to show whole. All of it is in ${where}: ` +
        "read it in parts with read_file (offset and limit) or search it with grep.]"
      );
    } catch {
      // Fall through to a plain cut.
    }
  }
  return `${output.slice(0, maxChars)}\n[Output cut at ${maxChars} of ${output.length} characters.]`;
}
