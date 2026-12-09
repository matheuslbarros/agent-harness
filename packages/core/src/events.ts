import type { StopReason, ToolCall, ToolResult, Usage } from "./types.ts";

export type HarnessEvent =
  | { readonly type: "text"; readonly delta: string }
  | { readonly type: "usage"; readonly usage: Usage }
  | { readonly type: "tool_call"; readonly call: ToolCall }
  | { readonly type: "tool_result"; readonly result: ToolResult }
  | { readonly type: "refusal" }
  | { readonly type: "compacted" }
  | { readonly type: "turn_end"; readonly stop: StopReason };

export type HarnessEventListener = (event: HarnessEvent) => void;

/** Typed events from the loop. The CLI (and later a web UI) only listens; it never drives the loop. */
export class EventBus {
  readonly #listeners = new Set<HarnessEventListener>();

  on(listener: HarnessEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  emit(event: HarnessEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        // A broken listener must never stop the agent loop.
        console.error("Event listener failed:", error);
      }
    }
  }
}
