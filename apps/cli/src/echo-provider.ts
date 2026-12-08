import type { ModelProvider, ModelRequest, ModelTurn } from "@harness/core";

/** Repeats the last message back, so the CLI can be tried without an API key. */
export class EchoProvider implements ModelProvider {
  readonly name = "fake";

  async complete(request: ModelRequest): Promise<ModelTurn> {
    const last = request.history.at(-1);
    const text = last?.type === "user" ? `You said: ${last.text}` : "Nothing to echo.";
    request.onText(text);
    return {
      text,
      calls: [],
      stop: "done",
      raw: { provider: "fake", items: [{ text }] },
      usage: { input: 0, output: 0, cached: 0 },
    };
  }
}
