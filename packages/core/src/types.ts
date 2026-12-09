export type ProviderName = "openai" | "anthropic" | "fake";

export type Effort = "low" | "medium" | "high";

/** The five ways a model turn can end, whatever the provider calls them. */
export type StopReason = "done" | "tool_calls" | "paused" | "truncated" | "refused";

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface ToolResult {
  readonly callId: string;
  readonly output: string;
  readonly isError: boolean;
}

/**
 * What a provider returned for one assistant turn, kept so it can be sent back unchanged:
 * OpenAI reasoning and compaction items, Anthropic thinking and compaction blocks.
 */
export interface ProviderRaw {
  readonly provider: ProviderName;
  readonly items: readonly unknown[];
}

export interface UserItem {
  readonly type: "user";
  readonly text: string;
}

export interface AssistantItem {
  readonly type: "assistant";
  readonly text: string;
  readonly calls: readonly ToolCall[];
  readonly raw: ProviderRaw;
}

export interface ToolResultsItem {
  readonly type: "tool_results";
  readonly results: readonly ToolResult[];
}

export type Item = UserItem | AssistantItem | ToolResultsItem;

export interface Usage {
  readonly input: number;
  readonly output: number;
  readonly cached: number;
}

export interface ModelTurn {
  readonly text: string;
  readonly calls: readonly ToolCall[];
  readonly stop: StopReason;
  readonly raw: ProviderRaw;
  readonly usage: Usage;
  /** The provider summarized earlier context on this turn to stay under its limit. */
  readonly compacted?: boolean;
}

/** A tool as a provider sees it: a name, a description and a JSON schema for its input. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /**
   * Whether the provider may hold the model to the schema exactly. Default true. Schemas we
   * don't write ourselves, such as MCP tools', may not meet strict mode's rules, so they say false.
   */
  readonly strict?: boolean;
}

export interface ModelRequest {
  readonly system: string;
  readonly tools: readonly ToolSpec[];
  readonly history: readonly Item[];
  readonly effort: Effort;
  readonly onText: (delta: string) => void;
}

export interface ModelProvider {
  readonly name: ProviderName;
  complete(request: ModelRequest): Promise<ModelTurn>;
}
