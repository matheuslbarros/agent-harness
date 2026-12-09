import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaRawMessageStreamEvent,
  BetaTool,
  BetaToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  type Item,
  type ModelProvider,
  type ModelRequest,
  type ModelTurn,
  ProviderMismatchError,
  type StopReason,
  type ToolCall,
  type ToolSpec,
} from "@harness/core";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";
const DEFAULT_MAX_TOKENS = 64_000;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const COMPACTION_BETA = "compact-2026-01-12";
export const DEFAULT_ANTHROPIC_COMPACT_AT = 150_000;

/** The parts of the SDK's message stream the adapter uses, so tests can replay recorded events. */
export interface MessageEventStream extends AsyncIterable<BetaRawMessageStreamEvent> {
  finalMessage(): Promise<BetaMessage>;
}

export type OpenMessageStream = (params: BetaMessageStreamParams) => MessageEventStream;

export interface AnthropicProviderOptions {
  readonly openStream: OpenMessageStream;
  readonly model?: string;
  readonly maxTokens?: number;
  /**
   * Input tokens at which the API summarizes earlier context into a compaction block.
   * Set it to null to turn compaction off.
   */
  readonly compactAt?: number | null;
}

/**
 * Talks to the Messages API. Each turn's content blocks, thinking included, are kept in the
 * assistant item's `raw` and sent back unchanged, which preserved thinking requires.
 * If a safety classifier declines, the API retries on a fallback model it picks itself.
 */
export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic";
  readonly model: string;
  readonly #options: AnthropicProviderOptions;

  constructor(options: AnthropicProviderOptions) {
    this.#options = options;
    this.model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
  }

  async complete(request: ModelRequest): Promise<ModelTurn> {
    const stream = this.#options.openStream(this.buildParams(request));
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        request.onText(event.delta.text);
      }
    }
    return toModelTurn(await stream.finalMessage());
  }

  buildParams(request: ModelRequest): BetaMessageStreamParams {
    const params: BetaMessageStreamParams = {
      model: this.model,
      max_tokens: this.#options.maxTokens ?? DEFAULT_MAX_TOKENS,
      system: request.system,
      messages: toMessages(request.history),
      thinking: { type: "adaptive" },
      output_config: { effort: request.effort },
      cache_control: { type: "ephemeral" },
      betas: [FALLBACK_BETA],
      fallbacks: "default",
    };
    const compactAt =
      this.#options.compactAt === undefined
        ? DEFAULT_ANTHROPIC_COMPACT_AT
        : this.#options.compactAt;
    if (compactAt !== null) {
      // The compaction block comes back in the content, which `raw` keeps and sends back.
      params.betas = [FALLBACK_BETA, COMPACTION_BETA];
      params.context_management = {
        edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: compactAt } }],
      };
    }
    if (request.tools.length > 0) {
      params.tools = request.tools.map(toTool);
    }
    return params;
  }
}

export interface CreateAnthropicProviderOptions
  extends Omit<AnthropicProviderOptions, "openStream"> {
  readonly apiKey?: string;
  /** For tests. */
  readonly baseURL?: string;
}

/** Builds a provider on the real SDK. Credentials fall back to ANTHROPIC_API_KEY or `ant auth login`. */
export function createAnthropicProvider(
  options: CreateAnthropicProviderOptions = {},
): AnthropicProvider {
  const { apiKey, baseURL, ...rest } = options;
  const client = new Anthropic({
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(baseURL === undefined ? {} : { baseURL }),
  });
  return new AnthropicProvider({
    ...rest,
    openStream: (params) => client.beta.messages.stream(params),
  });
}

// Tool input streams as it is generated; the tools layer validates it before anything runs.
function toTool(spec: ToolSpec): BetaTool {
  return {
    name: spec.name,
    description: spec.description,
    input_schema: { ...spec.inputSchema, type: "object" },
    strict: spec.strict ?? true,
    eager_input_streaming: true,
  };
}

export function toMessages(history: readonly Item[]): BetaMessageParam[] {
  return history.map((item): BetaMessageParam => {
    if (item.type === "user") {
      return { role: "user", content: item.text };
    }
    if (item.type === "assistant") {
      if (item.raw.provider !== "anthropic") {
        throw new ProviderMismatchError("anthropic", item.raw.provider);
      }
      return { role: "assistant", content: item.raw.items as BetaContentBlockParam[] };
    }
    return {
      role: "user",
      content: item.results.map(
        (result): BetaToolResultBlockParam => ({
          type: "tool_result",
          tool_use_id: result.callId,
          content: result.output,
          is_error: result.isError,
        }),
      ),
    };
  });
}

export function toModelTurn(message: BetaMessage): ModelTurn {
  const calls = message.content.flatMap(toToolCall);
  const cacheRead = message.usage.cache_read_input_tokens ?? 0;
  const cacheWrite = message.usage.cache_creation_input_tokens ?? 0;
  return {
    text: message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
    calls,
    stop: toStopReason(message, calls.length),
    raw: { provider: "anthropic", items: message.content },
    compacted: message.content.some((block) => block.type === "compaction"),
    usage: {
      // Anthropic counts cached input apart; the neutral count includes it, as OpenAI's does.
      input: message.usage.input_tokens + cacheRead + cacheWrite,
      output: message.usage.output_tokens,
      cached: cacheRead,
    },
  };
}

function toToolCall(block: BetaContentBlock): ToolCall[] {
  if (block.type !== "tool_use") {
    return [];
  }
  return [{ id: block.id, name: block.name, input: block.input }];
}

function toStopReason(message: BetaMessage, callCount: number): StopReason {
  switch (message.stop_reason) {
    case "refusal":
      return "refused";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "truncated";
    case "pause_turn":
    case "compaction":
      return "paused";
    default:
      return callCount > 0 ? "tool_calls" : "done";
  }
}
