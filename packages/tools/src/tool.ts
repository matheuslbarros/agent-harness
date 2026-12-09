import type { ToolSpec } from "@harness/core";
import { z } from "zod";
import { FileTracker } from "./file-tracker.ts";
import type { Workspace } from "./workspace.ts";

export interface ToolContext {
  readonly workspace: Workspace;
  readonly files: FileTracker;
}

export function createToolContext(workspace: Workspace): ToolContext {
  return { workspace, files: new FileTracker() };
}

/** What the user sees before approving a change. */
export interface ChangePreview {
  readonly summary: string;
  readonly preview?: string;
  /** What answering "always" covers, such as "this command"; the tool when left out. */
  readonly always?: string;
}

/** read tools run freely; write tools wait for the user's approval. */
export type ToolAccess = "read" | "write";

/**
 * For tools whose need for approval depends on the input. null means it runs without asking.
 * A string means it asks, and an "always" answer covers every later call with the same string.
 */
export type ApprovalScope = string | null;

/** A tool with a Zod schema for its input. The runner checks every input before `run` sees it. */
export interface Tool<Input extends z.ZodType = z.ZodType> {
  readonly name: string;
  readonly description: string;
  readonly input: Input;
  readonly access?: ToolAccess;
  /**
   * A JSON schema to send in place of the one made from `input`, for tools described
   * elsewhere (MCP). `input` still checks what arrives. Such tools are sent non-strict.
   */
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  /**
   * For write tools: works out the change and shows it for approval. It may throw a
   * ToolError, so a change that would fail is reported before anyone is asked.
   */
  describe?(input: z.output<Input>, context: ToolContext): Promise<ChangePreview>;
  /**
   * Decides per call whether to ask, in place of `access`. Leave it out to ask for every
   * write tool call, with "always" covering the whole tool.
   */
  approvalScope?(input: z.output<Input>): ApprovalScope;
  run(input: z.output<Input>, context: ToolContext): Promise<string>;
}

export function defineTool<Input extends z.ZodType>(tool: Tool<Input>): Tool<Input> {
  return tool;
}

// Strict tool modes on both APIs reject some JSON Schema keywords. Zod still checks them here.
const KEYWORDS_LEFT_TO_ZOD = new Set([
  "$schema",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
]);

/** Turns a tool into the neutral spec that providers send to the model. */
export function toToolSpec(tool: Tool): ToolSpec {
  if (tool.inputSchema !== undefined) {
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      strict: false,
    };
  }
  const schema = z.toJSONSchema(tool.input, { target: "draft-2020-12", io: "output" });
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: stripKeywords(schema) as Record<string, unknown>,
  };
}

function stripKeywords(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripKeywords);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value)
    .filter(([key]) => !KEYWORDS_LEFT_TO_ZOD.has(key))
    .map(([key, child]) => [
      key,
      key === "properties" ? stripProperties(child) : stripKeywords(child),
    ]);
  return Object.fromEntries(entries);
}

// Inside `properties` the keys are field names, so a field called "pattern" must stay.
function stripProperties(properties: unknown): unknown {
  if (properties === null || typeof properties !== "object") return properties;
  return Object.fromEntries(
    Object.entries(properties).map(([name, schema]) => [name, stripKeywords(schema)]),
  );
}
