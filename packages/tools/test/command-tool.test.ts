import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRunCommandTool, isAllowed } from "../src/command-tool.ts";
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  createToolSet,
  type ToolSet,
} from "../src/runner.ts";
import { createToolContext } from "../src/tool.ts";
import { makeWorkspace } from "./helpers.ts";

let cleanup: () => Promise<void>;
let asked: ApprovalRequest[];
let answers: ApprovalAnswer[];
let tools: ToolSet;

beforeEach(async () => {
  const made = await makeWorkspace({ "calc.py": "x\ny\n" });
  cleanup = made.cleanup;
  asked = [];
  answers = [];
  tools = createToolSet(
    [createRunCommandTool({ allowed: ["cat", "git status"], env: { PATH: process.env.PATH } })],
    createToolContext(made.workspace),
    {
      approve: async (request) => {
        asked.push(request);
        return answers.shift() ?? "no";
      },
    },
  );
});
afterEach(() => cleanup());

async function run(command: string, timeout: number | null = null) {
  const [result] = await tools.execute(
    [{ id: "1", name: "run_command", input: { command, timeout_seconds: timeout } }],
    {} as never,
  );
  if (result === undefined) throw new Error("no result");
  return result;
}

describe("isAllowed", () => {
  const allowed = [
    ["npm", "test"],
    ["git", "status"],
  ];
  it("matches on the first words", () => {
    expect(isAllowed("npm test", allowed)).toBe(true);
    expect(isAllowed("  npm   test -- calc ", allowed)).toBe(true);
    expect(isAllowed("npm install", allowed)).toBe(false);
    expect(isAllowed("npm", allowed)).toBe(false);
  });
  it("never allows chaining, pipes, redirects or variables", () => {
    for (const command of [
      "npm test && rm -rf src",
      "npm test; rm x",
      "npm test | tee out",
      "npm test > out",
      "git status $(rm x)",
      "git status `rm x`",
      "npm test\nrm x",
    ]) {
      expect(isAllowed(command, allowed)).toBe(false);
    }
  });
});

describe("run_command", () => {
  it("runs an allowed command in the workspace without asking", async () => {
    const result = await run("cat calc.py");
    expect(asked).toEqual([]);
    expect(result).toMatchObject({ isError: false, output: "Exit code: 0\nx\ny" });
  });

  it("asks before any other command and reports a no", async () => {
    const result = await run("echo hi");
    expect(asked).toEqual([
      { tool: "run_command", summary: "Run: echo hi", always: "this exact command" },
    ]);
    expect(result).toMatchObject({ isError: true, output: "The user declined this." });
  });

  it("remembers always for that exact command only", async () => {
    answers = ["always"];
    expect((await run("echo hi")).output).toBe("Exit code: 0\nhi");
    expect((await run("echo hi")).output).toBe("Exit code: 0\nhi");
    expect(asked).toHaveLength(1);
    await run("echo bye");
    expect(asked).toHaveLength(2);
  });

  it("returns stderr and a failing exit code", async () => {
    answers = ["yes"];
    const result = await run("echo oops >&2; exit 3");
    expect(result).toMatchObject({ isError: false, output: "Exit code: 3\noops" });
  });

  it("stops a command that runs too long", async () => {
    answers = ["yes"];
    const started = Date.now();
    const result = await run("sleep 30", 1);
    expect(result.output).toBe("Stopped after 1 seconds without finishing.\n(no output)");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("refuses everything that isn't allowed when no one can approve", async () => {
    const made = await makeWorkspace({});
    const headless = createToolSet(
      [createRunCommandTool({ allowed: ["pwd"] })],
      createToolContext(made.workspace),
    );
    const [ok, refused] = await headless.execute(
      [
        { id: "1", name: "run_command", input: { command: "pwd", timeout_seconds: null } },
        { id: "2", name: "run_command", input: { command: "echo hi", timeout_seconds: null } },
      ],
      {} as never,
    );
    expect(ok?.output).toContain(made.workspace.root);
    expect(refused).toMatchObject({ isError: true });
    await made.cleanup();
  });

  it("leaves the harness's API keys out of the environment by default", async () => {
    const made = await makeWorkspace({});
    process.env.TAVILY_API_KEY = "tvly-test";
    try {
      const set = createToolSet(
        [createRunCommandTool({ allowed: ["env"] })],
        createToolContext(made.workspace),
      );
      const [result] = await set.execute(
        [{ id: "1", name: "run_command", input: { command: "env", timeout_seconds: null } }],
        {} as never,
      );
      expect(result?.output).not.toContain("TAVILY_API_KEY");
    } finally {
      delete process.env.TAVILY_API_KEY;
      await made.cleanup();
    }
  });
});
