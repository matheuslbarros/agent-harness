import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider } from "@harness/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { runRepl } from "../src/repl.ts";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "harness-app-"));
  await mkdir(join(base, "home/skills/greeting"), { recursive: true });
  await writeFile(
    join(base, "home/skills/greeting/SKILL.md"),
    "---\nname: greeting\ndescription: Says hello in pirate speak.\n---\nSay ahoy.\n",
  );
  await mkdir(join(base, "ws/.harness/skills/broken"), { recursive: true });
  await writeFile(join(base, "ws/.harness/skills/broken/SKILL.md"), "no frontmatter");
});
afterEach(() => rm(base, { recursive: true, force: true }));

async function start(provider: FakeProvider, lines: string[]) {
  let out = "";
  const write = (text: string) => {
    out += text;
  };
  const readLine = async () => lines.shift() ?? null;
  const app = await createApp({
    provider,
    workspaceFolder: join(base, "ws"),
    effort: "low",
    readLine,
    write,
    home: join(base, "home"),
  });
  await runRepl(app.session, readLine, write, app.repl);
  return { app, out: () => out };
}

describe("skills in the chat", () => {
  it("lists skills in the prompt, adds load_skill and reports broken skills", async () => {
    const provider = new FakeProvider([{ text: "ok" }]);
    const { app } = await start(provider, ["hi"]);
    expect(app.session.systemPrompt).toContain("- greeting: Says hello in pirate speak.");
    expect(app.session.systemPrompt).not.toContain("Say ahoy.");
    expect(app.session.tools.map((tool) => tool.name)).toContain("load_skill");
    expect(app.notices).toHaveLength(1);
  });

  it("/skills lists them and /<name> sends the skill with the request", async () => {
    const provider = new FakeProvider([{ text: "Ahoy!" }]);
    const { out } = await start(provider, ["/skills", "/greeting my friend Ana"]);
    expect(out()).toContain("/greeting  Says hello in pirate speak. (user)");
    const sent = provider.requests[0]?.history.at(-1);
    expect(sent).toMatchObject({ type: "user" });
    expect(sent?.type === "user" && sent.text).toMatch(
      /<skill name="greeting">\nSay ahoy.\n<\/skill>\n\nmy friend Ana$/,
    );
  });

  it("lets the agent read a skill's files but not change them", async () => {
    const skillFile = join(base, "home/skills/greeting/SKILL.md");
    const provider = new FakeProvider([
      {
        calls: [
          { id: "r", name: "read_file", input: { path: skillFile, offset: null, limit: null } },
          { id: "w", name: "write_file", input: { path: skillFile, content: "hacked" } },
        ],
      },
      { text: "done" },
    ]);
    const { app } = await start(provider, ["try it"]);
    const results = app.session.items.find((item) => item.type === "tool_results");
    expect(results?.type === "tool_results" && results.results.map((r) => r.isError)).toEqual([
      false,
      true,
    ]);
  });
});

describe("memory in the chat", () => {
  it("remembers a preference in one session and puts it in the next session's prompt", async () => {
    const first = new FakeProvider([
      {
        calls: [
          {
            id: "m1",
            name: "memory_write",
            input: {
              path: "user/code-style.md",
              description: "How the user likes code written",
              content: "- Uses double quotes in TypeScript (said 2026-12-09)",
            },
          },
        ],
      },
      { text: "Noted." },
    ]);
    const { out } = await start(first, ["I use double quotes"]);
    expect(out()).toContain("(memory saved: user/code-style.md)");

    const second = new FakeProvider([{ text: "ok" }]);
    const { app } = await start(second, ["/memory", "hi"]);
    expect(app.session.systemPrompt).toContain(
      "- user/code-style.md: How the user likes code written",
    );
    expect(app.session.systemPrompt).toContain("(said ");
    expect(app.session.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "memory_read",
        "memory_search",
        "memory_write",
        "memory_edit",
        "memory_delete",
      ]),
    );
  });

  it("keeps the file tools out of the memory folders", async () => {
    await mkdir(join(base, "ws/.harness/memory"), { recursive: true });
    const provider = new FakeProvider([
      {
        calls: [
          {
            id: "w1",
            name: "write_file",
            input: { path: ".harness/memory/sneaky.md", content: "x" },
          },
        ],
      },
      { text: "ok" },
    ]);
    await start(provider, ["save it", "y"]);
    const item = provider.requests[1]?.history.find((entry) => entry.type === "tool_results");
    expect(item?.type === "tool_results" && item.results[0]).toMatchObject({
      isError: true,
      output: expect.stringMatching(/read-only/),
    });
  });

  it("/memory lists and forgets", async () => {
    const lines = [
      "/memory",
      "/memory forget project/stack.md vitest",
      "/memory",
      "/memory forget project/stack.md",
    ];
    const { app, out } = await start(new FakeProvider([]), []);
    await app.memory.write("project/stack.md", "Stack", "- Node 22\n- Vitest");
    await runRepl(
      app.session,
      async () => lines.shift() ?? null,
      () => {},
      app.repl,
    );
    const text = out();
    expect(text).toContain("- project/stack.md: Stack");
    expect(text).toContain("Removed 1 line from project/stack.md.");
    expect(await app.memory.list()).toEqual([]);
  });
});

describe("memory review", () => {
  it("/reflect shows each suggestion and saves only the approved ones", async () => {
    const reviewer = new FakeProvider([
      {
        calls: [
          {
            id: "p1",
            name: "propose_memory_changes",
            input: {
              changes: [
                {
                  action: "write",
                  path: "user/code-style.md",
                  description: "Code style",
                  content: "- Double quotes (said 2026-12-09)",
                  reason: "You asked for double quotes.",
                },
                {
                  action: "write",
                  path: "project/guess.md",
                  description: "A guess",
                  content: "- Maybe uses Jest",
                  reason: "Seemed likely.",
                },
              ],
            },
          },
        ],
      },
    ]);
    let out = "";
    const lines = ["use double quotes please", "/reflect", "y", "n", "/reflect"];
    const readLine = async () => lines.shift() ?? null;
    const app = await createApp({
      provider: new FakeProvider([{ text: "Sure." }]),
      reflectionProvider: reviewer,
      workspaceFolder: join(base, "ws"),
      effort: "low",
      readLine,
      write: (text) => {
        out += text;
      },
      home: join(base, "home"),
      today: "2026-12-09",
    });
    expect(await runRepl(app.session, readLine, () => {}, app.repl)).toBe("eof");
    expect(out).toContain("? Remember user/code-style.md: You asked for double quotes.");
    expect(out).toContain("Memory review done: 1 of 2 saved.");
    expect(out).toContain("Nothing new to review.");
    expect((await app.memory.list()).map((entry) => entry.path)).toEqual(["user/code-style.md"]);
  });
});

describe("subagents in the chat", () => {
  it("hands work to a helper, shows its progress and passes back only its answer", async () => {
    await writeFile(join(base, "ws/notes.md"), "Deploys happen on Fridays.\n");
    const provider = new FakeProvider([
      {
        calls: [
          {
            id: "t1",
            name: "task",
            input: {
              agent: "researcher",
              description: "Find deploy day",
              prompt: "When do deploys happen?",
            },
          },
        ],
      },
      // The helper's own turns, on the same provider.
      {
        calls: [
          {
            id: "r1",
            name: "grep",
            input: { pattern: "Deploy", path: null, glob: null, ignore_case: null },
          },
        ],
      },
      { text: "Fridays (notes.md:1)." },
      (request) => {
        const last = request.history.at(-1);
        return { text: last?.type === "tool_results" ? `Answer: ${last.results[0]?.output}` : "?" };
      },
    ]);
    const { app, out } = await start(provider, ["/agents", "when do we deploy?"]);
    expect(out()).toContain("researcher  Finds and reads files");
    expect(out()).toContain("[researcher #1: Find deploy day] → grep");
    expect(out()).toContain("Answer: Fridays (notes.md:1).");
    expect(provider.requests[1]?.system).toContain(
      `Your workspace is the folder ${app.workspace.root}`,
    );
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).not.toContain("task");
  });
});

describe("session folder", () => {
  it("keeps the file tools from changing saved session files", async () => {
    const provider = new FakeProvider([
      {
        calls: [
          {
            id: "w1",
            name: "write_file",
            input: { path: ".harness/sessions/x.txt", content: "x" },
          },
        ],
      },
      { text: "ok" },
    ]);
    const { app } = await start(provider, ["try"]);
    expect(app.sessionFolder).toBe(join(app.workspace.root, ".harness/sessions", app.sessionId));
    const item = provider.requests[1]?.history.find((entry) => entry.type === "tool_results");
    expect(item?.type === "tool_results" && item.results[0]?.output).toMatch(/read-only/);
  });
});

describe("MCP servers", () => {
  it("asks before starting a project's server, then asks before each call", async () => {
    const fakeServer = join(import.meta.dirname, "../../../packages/mcp/test/fake-server.mjs");
    await writeFile(
      join(base, "ws/harness.config.json"),
      JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [fakeServer] } } }),
    );
    const provider = new FakeProvider([
      { calls: [{ id: "m1", name: "mcp__fake__add", input: { a: 20, b: 22 } }] },
      (request) => {
        const last = request.history.at(-1);
        return { text: last?.type === "tool_results" ? `Sum: ${last.results[0]?.output}` : "?" };
      },
    ]);
    const { app, out } = await start(provider, ["y", "add 20 and 22", "y", "/mcp"]);
    try {
      expect(out()).toContain('harness.config.json wants to start the MCP server "fake"');
      expect(app.notices).toContain("MCP server fake: 2 tools (each call asks first).");
      expect(out()).toContain("? Call add on the fake MCP server");
      expect(out()).toContain("Sum: 42");
      expect(out()).toContain("fake: mcp__fake__add, mcp__fake__fail");
    } finally {
      await app.close();
    }
  });

  it("doesn't start a project's server without a yes", async () => {
    await writeFile(
      join(base, "ws/harness.config.json"),
      JSON.stringify({ mcpServers: { other: { command: "definitely-not-a-command" } } }),
    );
    const { app } = await start(new FakeProvider([]), ["n"]);
    expect(app.notices).toContain("Didn't start the other MCP server.");
  });
});
