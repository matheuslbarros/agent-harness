import {
  HarnessError,
  type Item,
  type ModelProvider,
  type ModelRequest,
  type ModelTurn,
  ProviderMismatchError,
  type StopReason,
  type ToolCall,
  type ToolSpec,
} from "@harness/core";
import OpenAI from "openai";
import { toResponseInputItems } from "openai/lib/responses/ResponseInputItems";
import type {
  FunctionTool,
  Response,
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";

export const DEFAULT_OPENAI_MODEL = "gpt-6.2-astra";
/** A smaller model for side jobs such as the end-of-chat memory review. */
export const DEFAULT_OPENAI_REFLECTION_MODEL = "gpt-6.1-terra";

/** The parts of the SDK's response stream the adapter uses, so tests can replay recorded events. */
export interface ResponseEventStream extends AsyncIterable<ResponseStreamEvent> {
  finalResponse(): Promise<Response>;
}

export type OpenResponseStream = (params: ResponseCreateParamsStreaming) => ResponseEventStream;

export interface OpenAIProviderOptions {
  readonly openStream: OpenResponseStream;
  readonly model?: string;
  readonly maxOutputTokens?: number;
  /** Lets OpenAI route turns of one session to the same cache. */
  readonly promptCacheKey?: string;
  /**
   * Input tokens at which the server compacts the conversation into one encrypted item.
   * Set it to null to turn compaction off.
   */
  readonly compactThreshold?: number | null;
}

export const DEFAULT_OPENAI_COMPACT_THRESHOLD = 150_000;

/** OpenAI said the response failed or was cancelled. */
export class OpenAIResponseError extends HarnessError {
  readonly status: string;

  constructor(status: string, detail: string) {
    super(`The OpenAI response ${status}: ${detail}`);
    this.status = status;
  }
}

/**
 * Talks to the Responses API with `store: false`. Each turn's output items, encrypted
 * reasoning included, are kept in the assistant item's `raw` and sent back unchanged.
 */
export class OpenAIProvider implements ModelProvider {
  readonly name = "openai";
  readonly model: string;
  readonly #options: OpenAIProviderOptions;

  constructor(options: OpenAIProviderOptions) {
    this.#options = options;
    this.model = options.model ?? DEFAULT_OPENAI_MODEL;
  }

  async complete(request: ModelRequest): Promise<ModelTurn> {
    const stream = this.#options.openStream(this.buildParams(request));
    for await (const event of stream) {
      if (event.type === "response.output_text.delta") {
        request.onText(event.delta);
      }
    }
    return toModelTurn(await stream.finalResponse());
  }

  buildParams(request: ModelRequest): ResponseCreateParamsStreaming {
    const params: ResponseCreateParamsStreaming = {
      model: this.model,
      instructions: request.system,
      input: toInput(request.history),
      reasoning: { effort: request.effort },
      store: false,
      include: ["reasoning.encrypted_content"],
      stream: true,
    };
    if (request.tools.length > 0) {
      params.tools = request.tools.map(toFunctionTool);
    }
    if (this.#options.maxOutputTokens !== undefined) {
      params.max_output_tokens = this.#options.maxOutputTokens;
    }
    if (this.#options.promptCacheKey !== undefined) {
      params.prompt_cache_key = this.#options.promptCacheKey;
    }
    const threshold =
      this.#options.compactThreshold === undefined
        ? DEFAULT_OPENAI_COMPACT_THRESHOLD
        : this.#options.compactThreshold;
    if (threshold !== null) {
      params.context_management = [{ type: "compaction", compact_threshold: threshold }];
    }
    return params;
  }
}

export interface CreateOpenAIProviderOptions extends Omit<OpenAIProviderOptions, "openStream"> {
  readonly apiKey?: string;
  /** For tests or an OpenAI-compatible server. */
  readonly baseURL?: string;
}

/** Builds a provider on the real SDK. The key falls back to OPENAI_API_KEY. */
export function createOpenAIProvider(options: CreateOpenAIProviderOptions = {}): OpenAIProvider {
  const { apiKey, baseURL, ...rest } = options;
  const client = new OpenAI({
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(baseURL === undefined ? {} : { baseURL }),
  });
  return new OpenAIProvider({
    ...rest,
    openStream: (params) => client.responses.stream(params),
  });
}

function toFunctionTool(spec: ToolSpec): FunctionTool {
  return {
    type: "function",
    name: spec.name,
    description: spec.description,
    parameters: { ...spec.inputSchema },
    strict: spec.strict ?? true,
  };
}

/**
 * Turns the history into input items. Everything before the latest compaction item is left out:
 * that item carries the earlier context, and OpenAI suggests dropping the rest to keep requests small.
 */
export function toInput(history: readonly Item[]): ResponseInputItem[] {
  const input: ResponseInputItem[] = [];
  for (const item of history) {
    if (item.type === "user") {
      input.push({ type: "message", role: "user", content: item.text });
    } else if (item.type === "assistant") {
      if (item.raw.provider !== "openai") {
        throw new ProviderMismatchError("openai", item.raw.provider);
      }
      input.push(...toResponseInputItems(item.raw.items as ResponseOutputItem[]));
    } else {
      for (const result of item.results) {
        input.push({
          type: "function_call_output",
          call_id: result.callId,
          output: result.isError ? `Error: ${result.output}` : result.output,
        });
      }
    }
  }
  const lastCompaction = input.findLastIndex((item) => item.type === "compaction");
  return lastCompaction <= 0 ? input : input.slice(lastCompaction);
}

export function toModelTurn(response: Response): ModelTurn {
  if (response.status === "failed" || response.status === "cancelled") {
    throw new OpenAIResponseError(response.status, response.error?.message ?? "no details given");
  }
  const calls = response.output.flatMap(toToolCall);
  return {
    text: response.output_text,
    calls,
    stop: toStopReason(response, calls.length),
    raw: { provider: "openai", items: response.output },
    compacted: response.output.some((item) => item.type === "compaction"),
    usage: {
      input: response.usage?.input_tokens ?? 0,
      output: response.usage?.output_tokens ?? 0,
      cached: response.usage?.input_tokens_details.cached_tokens ?? 0,
    },
  };
}

function toToolCall(item: ResponseOutputItem): ToolCall[] {
  if (item.type !== "function_call") {
    return [];
  }
  return [{ id: item.call_id, name: item.name, input: parseArguments(item.arguments) }];
}

// Bad JSON is passed through as a string so the tool runner reports it back as an error result.
function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toStopReason(response: Response, callCount: number): StopReason {
  if (response.status === "incomplete") {
    return response.incomplete_details?.reason === "content_filter" ? "refused" : "truncated";
  }
  if (hasRefusal(response.output)) {
    return "refused";
  }
  return callCount > 0 ? "tool_calls" : "done";
}

function hasRefusal(output: readonly ResponseOutputItem[]): boolean {
  return output.some(
    (item) => item.type === "message" && item.content.some((part) => part.type === "refusal"),
  );
}
