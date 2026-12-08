import { EventBus, type HarnessEvent } from "./events.ts";
import type {
  Effort,
  Item,
  ModelProvider,
  ToolCall,
  ToolResult,
  ToolSpec,
} from "./types.ts";

/** Runs one batch of tool calls and returns exactly one result per call, in the same order. */
export type ToolExecutor = (calls: readonly ToolCall[], session: Session) => Promise<ToolResult[]>;

export interface SessionOptions {
  readonly provider: ModelProvider;
  readonly systemPrompt: string;
  readonly tools?: readonly ToolSpec[];
  readonly executeTools?: ToolExecutor;
  readonly effort?: Effort;
  readonly maxSteps?: number;
  /** Called once for every appended item, for example to write a transcript. */
  readonly onItem?: (item: Item) => void;
}

const DEFAULT_MAX_STEPS = 50;

/**
 * One conversation with one provider. The system prompt and tools are fixed when the session
 * starts, and the history only ever grows: items are frozen and never edited or removed.
 */
export class Session {
  readonly provider: ModelProvider;
  readonly systemPrompt: string;
  readonly tools: readonly ToolSpec[];
  readonly effort: Effort;
  readonly maxSteps: number;
  readonly events = new EventBus();

  #items: readonly Item[] = Object.freeze([]);
  readonly #executeTools: ToolExecutor;
  readonly #onItem: ((item: Item) => void) | undefined;

  constructor(options: SessionOptions) {
    this.provider = options.provider;
    this.systemPrompt = options.systemPrompt;
    this.tools = Object.freeze([...(options.tools ?? [])].map((tool) => Object.freeze({ ...tool })));
    this.effort = options.effort ?? "high";
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.#executeTools = options.executeTools ?? rejectAllTools;
    this.#onItem = options.onItem;
  }

  get items(): readonly Item[] {
    return this.#items;
  }

  append(item: Item): void {
    const frozen = freezeItem(item);
    this.#items = Object.freeze([...this.#items, frozen]);
    this.#onItem?.(frozen);
  }

  emit(event: HarnessEvent): void {
    this.events.emit(event);
  }

  async runTools(calls: readonly ToolCall[]): Promise<ToolResult[]> {
    return this.#executeTools(calls, this);
  }
}

async function rejectAllTools(calls: readonly ToolCall[]): Promise<ToolResult[]> {
  return calls.map((call) => ({
    callId: call.id,
    output: `No tool named "${call.name}" is available in this session.`,
    isError: true,
  }));
}

function freezeItem(item: Item): Item {
  switch (item.type) {
    case "user":
      return Object.freeze({ ...item });
    case "assistant":
      return Object.freeze({
        ...item,
        calls: Object.freeze(item.calls.map((call) => Object.freeze({ ...call }))),
        raw: Object.freeze({ ...item.raw, items: Object.freeze([...item.raw.items]) }),
      });
    case "tool_results":
      return Object.freeze({
        ...item,
        results: Object.freeze(item.results.map((result) => Object.freeze({ ...result }))),
      });
  }
}
