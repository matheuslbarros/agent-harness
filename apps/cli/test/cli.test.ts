import { Session } from "@harness/core";
import { describe, expect, it } from "vitest";
import { parseCliArgs, UsageError } from "../src/args.ts";
import { EchoProvider } from "../src/echo-provider.ts";
import { createRenderer, formatUsage, renderTodos } from "../src/render.ts";
import { runRepl } from "../src/repl.ts";

describe("parseCliArgs", () => {
  it("defaults to OpenAI with high effort", () => {
    expect(parseCliArgs([])).toEqual({
      provider: "openai",
      model: undefined,
      effort: "high",
      workspace: undefined,
      reflect: true,
      reflectModel: undefined,
      hiddenSkills: [],
      help: false,
    });
  });

  it("reads every flag", () => {
    expect(
      parseCliArgs([
        "--provider",
        "fake",
        "--model",
        "m",
        "--effort",
        "low",
        "--workspace",
        "../w",
        "--no-reflect",
        "--reflect-model",
        "small",
        "--no-skill",
        "study",
        "--no-skill",
        "tune-up",
        "--help",
      ]),
    ).toEqual({
      provider: "fake",
      model: "m",
      effort: "low",
      workspace: "../w",
      reflect: false,
      reflectModel: "small",
      hiddenSkills: ["study", "tune-up"],
      help: true,
    });
  });

  it("rejects unknown values and flags", () => {
    expect(() => parseCliArgs(["--effort", "max"])).toThrow(UsageError);
    expect(() => parseCliArgs(["--provider", "gemini"])).toThrow(UsageError);
    expect(parseCliArgs(["--provider", "anthropic"]).provider).toBe("anthropic");
    expect(() => parseCliArgs(["--verbose"])).toThrow(UsageError);
  });
});

describe("createRenderer", () => {
  it("prints text, tool calls, errors and the turn's summed usage", () => {
    let out = "";
    const render = createRenderer((text) => {
      out += text;
    });

    render({ type: "text", delta: "Looking" });
    render({ type: "usage", usage: { input: 100, output: 10, cached: 0 } });
    render({ type: "tool_call", call: { id: "c1", name: "read_file", input: { path: "a" } } });
    render({
      type: "tool_result",
      result: { callId: "c1", output: "No such file\nmore", isError: true },
    });
    render({ type: "usage", usage: { input: 150, output: 20, cached: 90 } });
    render({ type: "text", delta: "Done." });
    render({ type: "turn_end", stop: "done" });

    expect(out).toBe(
      'Looking\n→ read_file {"path":"a"}\n  ✗ No such file\nDone.\n[tokens: 250 in (90 cached), 30 out]\n\n',
    );
  });

  it("resets usage between turns and says when an answer was cut off", () => {
    let out = "";
    const render = createRenderer((text) => {
      out += text;
    });

    render({ type: "usage", usage: { input: 5, output: 5, cached: 0 } });
    render({ type: "turn_end", stop: "done" });
    out = "";
    render({ type: "turn_end", stop: "truncated" });

    expect(out).toBe(
      `\n(The answer was cut off at the output limit.)\n${formatUsage({ input: 0, output: 0, cached: 0 })}\n\n`,
    );
  });
});

describe("runRepl", () => {
  it("chats until /exit, handles commands and keeps going after an error", async () => {
    const session = new Session({ provider: new EchoProvider(), systemPrompt: "Echo." });
    const lines = ["hello", "", "/help", "/nope", "again", "/exit", "never read"];
    let out = "";
    session.events.on(
      createRenderer((text) => {
        out += text;
      }),
    );

    await runRepl(
      session,
      async () => lines.shift() ?? null,
      (text) => {
        out += text;
      },
    );

    expect(lines).toEqual(["never read"]);
    expect(out).toContain("You said: hello");
    expect(out).toContain("You said: again");
    expect(out).toMatch(/\/exit\s+leave/);
    expect(out).toContain("Unknown command /nope.");
    expect(session.items.filter((item) => item.type === "user")).toHaveLength(2);
  });

  it("prints a failed turn and reads the next line", async () => {
    const session = new Session({
      provider: {
        name: "fake",
        complete: async () => {
          throw new Error("rate limited");
        },
      },
      systemPrompt: "Fail.",
    });
    const lines = ["one", "two"];
    let out = "";

    await runRepl(
      session,
      async () => lines.shift() ?? null,
      (text) => {
        out += text;
      },
    );

    expect(out).toBe("\nError: rate limited\n\n\nError: rate limited\n\n");
  });
});

describe("renderTodos", () => {
  it("shows the plan with a mark for each step", () => {
    expect(
      renderTodos([
        { content: "Read", status: "completed" },
        { content: "Write", status: "in_progress" },
        { content: "Test", status: "pending" },
      ]),
    ).toBe("\nPlan:\n  ✓ Read\n  ▸ Write\n  ○ Test\n");
    expect(renderTodos([])).toBe("\nPlan cleared.\n");
  });
});
