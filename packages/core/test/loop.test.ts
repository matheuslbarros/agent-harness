import { describe, expect, it } from "vitest";
import {
  FakeProvider,
  type HarnessEvent,
  type ModelProvider,
  ProviderMismatchError,
  runTurn,
  type ScriptStep,
  Session,
  type SessionOptions,
  StepLimitError,
  type ToolExecutor,
  ToolResultMismatchError,
  TruncatedToolCallError,
} from "../src/index.ts";

const readFileCall = { id: "call_1", name: "read_file", input: { path: "README.md" } };
const globCall = { id: "call_2", name: "glob", input: { pattern: "**/*.ts" } };

const echoTools: ToolExecutor = async (calls) =>
  calls.map((call) => ({ callId: call.id, output: `ran ${call.name}`, isError: false }));

function createSession(script: readonly ScriptStep[], options: Partial<SessionOptions> = {}) {
  const provider = new FakeProvider(script);
  const session = new Session({
    provider,
    systemPrompt: "You are a test agent.",
    executeTools: echoTools,
    ...options,
  });
  const events: HarnessEvent[] = [];
  session.events.on((event) => events.push(event));
  return { provider, session, events };
}

describe("runTurn", () => {
  it("ends with done when the model answers without tools", async () => {
    const { session, events } = createSession([{ text: "Hello there" }]);

    const stop = await runTurn(session, "Hi");

    expect(stop).toBe("done");
    expect(session.items.map((item) => item.type)).toEqual(["user", "assistant"]);
    const streamed = events.flatMap((event) => (event.type === "text" ? [event.delta] : []));
    expect(streamed.join("")).toBe("Hello there");
    expect(events.at(-1)).toEqual({ type: "turn_end", stop: "done" });
  });

  it("runs tool calls, sends all results back together and continues", async () => {
    const { provider, session } = createSession([
      { text: "Let me look.", calls: [readFileCall, globCall] },
      { text: "Found it." },
    ]);

    const stop = await runTurn(session, "What is in this repo?");

    expect(stop).toBe("done");
    expect(session.items.map((item) => item.type)).toEqual([
      "user",
      "assistant",
      "tool_results",
      "assistant",
    ]);
    const results = session.items[2];
    expect(results).toEqual({
      type: "tool_results",
      results: [
        { callId: "call_1", output: "ran read_file", isError: false },
        { callId: "call_2", output: "ran glob", isError: false },
      ],
    });
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.history).toHaveLength(3);
  });

  it("sends the same system prompt, tools and effort on every call", async () => {
    const tools = [
      { name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
    ];
    const { provider, session } = createSession([{ calls: [readFileCall] }, { text: "Done." }], {
      tools,
      effort: "low",
    });

    await runTurn(session, "Read the README");

    for (const request of provider.requests) {
      expect(request.system).toBe("You are a test agent.");
      expect(request.tools).toEqual(tools);
      expect(request.effort).toBe("low");
    }
  });

  it("keeps going after a paused turn without running tools", async () => {
    let toolRuns = 0;
    const { provider, session } = createSession(
      [{ text: "Still searching", stop: "paused" }, { text: "Here is the answer." }],
      {
        executeTools: async (calls) => {
          toolRuns++;
          return echoTools(calls, session);
        },
      },
    );

    const stop = await runTurn(session, "Search the web");

    expect(stop).toBe("done");
    expect(toolRuns).toBe(0);
    expect(provider.requests).toHaveLength(2);
  });

  it("returns refused without appending the refused turn", async () => {
    const { session, events } = createSession([{ text: "", stop: "refused" }]);

    const stop = await runTurn(session, "Something not allowed");

    expect(stop).toBe("refused");
    expect(session.items.map((item) => item.type)).toEqual(["user"]);
    expect(events.some((event) => event.type === "refusal")).toBe(true);
  });

  it("never runs a tool call that was cut off by the output limit", async () => {
    let toolRuns = 0;
    const { session } = createSession([{ calls: [readFileCall], stop: "truncated" }], {
      executeTools: async (calls) => {
        toolRuns++;
        return echoTools(calls, session);
      },
    });

    await expect(runTurn(session, "Read it")).rejects.toThrow(TruncatedToolCallError);
    expect(toolRuns).toBe(0);
  });

  it("returns truncated when a text-only answer hits the output limit", async () => {
    const { session } = createSession([{ text: "A very long answ", stop: "truncated" }]);

    expect(await runTurn(session, "Write an essay")).toBe("truncated");
    expect(session.items.map((item) => item.type)).toEqual(["user", "assistant"]);
  });

  it("stops after the step limit", async () => {
    const forever: ScriptStep = () => ({ calls: [readFileCall] });
    const { session } = createSession([forever, forever, forever], { maxSteps: 3 });

    await expect(runTurn(session, "Loop forever")).rejects.toThrow(StepLimitError);
  });

  it("turns a crashing tool runner into error results instead of throwing", async () => {
    const { session } = createSession([{ calls: [readFileCall] }, { text: "That failed." }], {
      executeTools: async () => {
        throw new Error("disk on fire");
      },
    });

    expect(await runTurn(session, "Read it")).toBe("done");
    expect(session.items[2]).toEqual({
      type: "tool_results",
      results: [
        { callId: "call_1", output: "The tool runner failed: disk on fire", isError: true },
      ],
    });
  });

  it("answers unknown tools with an error result when no runner is set", async () => {
    const provider = new FakeProvider([{ calls: [readFileCall] }, { text: "Ok." }]);
    const session = new Session({ provider, systemPrompt: "Test" });

    await runTurn(session, "Read it");

    expect(session.items[2]).toEqual({
      type: "tool_results",
      results: [
        {
          callId: "call_1",
          output: 'No tool named "read_file" is available in this session.',
          isError: true,
        },
      ],
    });
  });

  it("rejects results that skip or reorder calls", async () => {
    const { session } = createSession([{ calls: [readFileCall, globCall] }], {
      executeTools: async () => [{ callId: "call_2", output: "ran glob", isError: false }],
    });

    await expect(runTurn(session, "Do both")).rejects.toThrow(ToolResultMismatchError);
  });

  it("rejects a turn made by another provider", async () => {
    const impostor: ModelProvider = {
      name: "openai",
      complete: async () => ({
        text: "hi",
        calls: [],
        stop: "done",
        raw: { provider: "anthropic", items: [] },
        usage: { input: 0, output: 0, cached: 0 },
      }),
    };
    const session = new Session({ provider: impostor, systemPrompt: "Test" });

    await expect(runTurn(session, "Hi")).rejects.toThrow(ProviderMismatchError);
  });
});

describe("Session", () => {
  it("keeps history append-only", async () => {
    const { session } = createSession([{ text: "Hello", calls: [] }]);
    await runTurn(session, "Hi");

    const first = session.items[0] as unknown as { text: string };
    expect(() => {
      first.text = "rewritten";
    }).toThrow(TypeError);
    expect(() => {
      (session.items as unknown as unknown[]).push({ type: "user", text: "sneaky" });
    }).toThrow(TypeError);
    expect(session.items).toHaveLength(2);
    expect(session.items[0]).toEqual({ type: "user", text: "Hi" });
  });

  it("reports every appended item for the transcript", async () => {
    const seen: string[] = [];
    const { session } = createSession([{ calls: [readFileCall] }, { text: "Done." }], {
      onItem: (item) => seen.push(item.type),
    });

    await runTurn(session, "Read it");

    expect(seen).toEqual(["user", "assistant", "tool_results", "assistant"]);
  });
});
