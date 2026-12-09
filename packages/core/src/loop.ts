import {
  ProviderMismatchError,
  StepLimitError,
  ToolResultMismatchError,
  TruncatedToolCallError,
} from "./errors.ts";
import type { Session } from "./session.ts";
import type { StopReason, ToolCall, ToolResult } from "./types.ts";

/**
 * Runs one user turn: call the model, run any tool calls, send the results back,
 * and repeat until the model is done or something stops it.
 */
export async function runTurn(session: Session, input: string): Promise<StopReason> {
  session.append({ type: "user", text: input });

  for (let step = 0; step < session.maxSteps; step++) {
    const turn = await session.provider.complete({
      system: session.systemPrompt,
      tools: session.tools,
      history: session.items,
      effort: session.effort,
      onText: (delta) => session.emit({ type: "text", delta }),
    });
    session.emit({ type: "usage", usage: turn.usage });
    if (turn.compacted === true) session.emit({ type: "compacted" });

    if (turn.raw.provider !== session.provider.name) {
      throw new ProviderMismatchError(session.provider.name, turn.raw.provider);
    }
    if (turn.stop === "refused") {
      session.emit({ type: "refusal" });
      return endTurn(session, "refused");
    }
    if (turn.stop === "truncated" && turn.calls.length > 0) {
      throw new TruncatedToolCallError();
    }

    session.append({ type: "assistant", text: turn.text, calls: turn.calls, raw: turn.raw });
    if (turn.stop === "paused") continue;
    if (turn.calls.length === 0) return endTurn(session, turn.stop);

    const results = await runToolCalls(session, turn.calls);
    session.append({ type: "tool_results", results });
  }

  throw new StepLimitError(session.maxSteps);
}

async function runToolCalls(session: Session, calls: readonly ToolCall[]): Promise<ToolResult[]> {
  for (const call of calls) session.emit({ type: "tool_call", call });

  let results: ToolResult[];
  try {
    results = await session.runTools(calls);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results = calls.map((call) => ({
      callId: call.id,
      output: `The tool runner failed: ${message}`,
      isError: true,
    }));
  }

  assertResultsMatchCalls(calls, results);
  for (const result of results) session.emit({ type: "tool_result", result });
  return results;
}

function assertResultsMatchCalls(calls: readonly ToolCall[], results: readonly ToolResult[]): void {
  const expected = calls.map((call) => call.id);
  const received = results.map((result) => result.callId);
  const matches =
    expected.length === received.length && expected.every((id, index) => id === received[index]);
  if (!matches) throw new ToolResultMismatchError(expected, received);
}

function endTurn(session: Session, stop: StopReason): StopReason {
  session.emit({ type: "turn_end", stop });
  return stop;
}
