import { FakeProviderExhaustedError } from "./errors.ts";
import type { ModelProvider, ModelRequest, ModelTurn, StopReason, ToolCall } from "./types.ts";

export interface ScriptedTurn {
  readonly text?: string;
  readonly calls?: readonly ToolCall[];
  readonly stop?: StopReason;
}

export type ScriptStep = ScriptedTurn | ((request: ModelRequest) => ScriptedTurn);

/**
 * A provider that plays back a script, one turn per call, so the loop can be tested
 * with no API calls. It records a copy of every request it receives.
 */
export class FakeProvider implements ModelProvider {
  readonly name = "fake";
  readonly requests: ModelRequest[] = [];

  readonly #script: readonly ScriptStep[];

  constructor(script: readonly ScriptStep[]) {
    this.#script = script;
  }

  async complete(request: ModelRequest): Promise<ModelTurn> {
    const callNumber = this.requests.length + 1;
    this.requests.push({ ...request, history: [...request.history] });

    const step = this.#script[callNumber - 1];
    if (step === undefined) throw new FakeProviderExhaustedError(callNumber);

    const scripted = typeof step === "function" ? step(request) : step;
    const text = scripted.text ?? "";
    const calls = scripted.calls ?? [];
    for (const word of splitForStreaming(text)) request.onText(word);

    return {
      text,
      calls,
      stop: scripted.stop ?? (calls.length > 0 ? "tool_calls" : "done"),
      raw: { provider: "fake", items: [{ text, calls }] },
      usage: { input: request.history.length, output: text.length, cached: 0 },
    };
  }
}

function splitForStreaming(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}
