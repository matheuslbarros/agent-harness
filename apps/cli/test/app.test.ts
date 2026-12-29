import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    expect(app.notices.filter((notice) => notice.startsWith("Skipped"))).toHaveLength(1);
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

  it("lets the agent write skills and agents, yours and the project's, after a yes", async () => {
    const userSkill = join(base, "home/skills/search/SKILL.md");
    const userAgent = join(base, "home/agents/reviewer.md");
    const provider = new FakeProvider([
      {
        calls: [
          { id: "a", name: "write_file", input: { path: userSkill, content: "s" } },
          { id: "b", name: "write_file", input: { path: userAgent, content: "r" } },
          {
            id: "c",
            name: "write_file",
            input: { path: ".harness/skills/x/SKILL.md", content: "x" },
          },
          {
            id: "d",
            name: "write_file",
            input: { path: join(base, "home/config.json"), content: "{}" },
          },
        ],
      },
      { text: "done" },
    ]);
    const { app } = await start(provider, ["make them", "y", "y", "n"]);
    const results = app.session.items.find((item) => item.type === "tool_results");
    expect(results?.type === "tool_results" && results.results.map((r) => r.isError)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(await readFile(userSkill, "utf8")).toBe("s");
    expect(await readFile(userAgent, "utf8")).toBe("r");
  });
});

describe("tools and allow lists", () => {
  it("runs allowed commands without asking and lists the tools with /tools", async () => {
    await writeFile(
      join(base, "home/config.json"),
      JSON.stringify({ allowedCommands: ["echo"], allowedDomains: ["example.com"] }),
    );
    const provider = new FakeProvider([
      {
        calls: [
          { id: "a", name: "run_command", input: { command: "echo hi", timeout_seconds: null } },
          { id: "b", name: "run_command", input: { command: "pwd", timeout_seconds: null } },
        ],
      },
      { text: "done" },
    ]);
    const { app, out } = await start(provider, ["go", "n", "/tools", "exit", "never read"]);
    const results = app.session.items.find((item) => item.type === "tool_results");
    expect(results?.type === "tool_results" && results.results.map((r) => r.output)).toEqual([
      "Exit code: 0\nhi",
      "The user declined this.",
    ]);
    expect(out()).toContain('→ run_command {"command":"echo hi"}');
    expect(out()).toContain("? Run: pwd (run_command)");
    expect(out()).toContain("run_command      Run a shell command in the workspace folder");
    expect(out()).toContain("(asks, except: echo)");
    expect(out()).toContain("(asks per site, except: example.com)");
    expect(out()).not.toContain("never read");
    expect(app.notices).toContain("web_search is off: add TAVILY_API_KEY to .env to turn it on.");
  });

  it("adds web_search when there's a Tavily key", async () => {
    const app = await createApp({
      provider: new FakeProvider([]),
      workspaceFolder: join(base, "ws"),
      effort: "low",
      readLine: async () => null,
      write: () => {},
      home: join(base, "home"),
      tavilyApiKey: "tvly-x",
    });
    expect(app.session.tools.map((tool) => tool.name)).toContain("web_search");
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

describe("/state", () => {
  it("shows the session, the plan, the context size and what was allowed always", async () => {
    await writeFile(join(base, "home/config.json"), JSON.stringify({ allowedCommands: [] }));
    const provider = new FakeProvider([
      {
        calls: [
          { id: "a", name: "run_command", input: { command: "echo hi", timeout_seconds: null } },
        ],
      },
      { text: "done" },
    ]);
    const { app, out } = await start(provider, ["go", "a", "/state", "/state forget", "/state"]);
    const text = out();
    expect(text).toContain(`Session    ${app.sessionId}, started just now`);
    expect(text).toContain("Model      fake, effort low");
    expect(text).toMatch(/Context {4}\d+ tokens in the last request \(0 cached\)/);
    expect(text).toContain("Messages   1 from you");
    expect(text).toContain("Plan       none");
    expect(text).toContain("Always     run_command: echo hi");
    expect(text).toContain("Took back 1; those calls ask again.");
    expect(text).toContain("Always     nothing allowed yet");
    expect(text).toContain(`Log        ${join(app.sessionFolder, "session.jsonl")}`);
  });

  it("says when nothing was allowed and refuses other arguments", async () => {
    const { out } = await start(new FakeProvider([]), ["/state forget", "/state everything"]);
    expect(out()).toContain("Nothing was allowed with always.");
    expect(out()).toContain("Usage: /state [forget]");
  });
});

describe("/compact", () => {
  it("starts a new session from a summary and sends the summary with the next message", async () => {
    const provider = new FakeProvider([
      { text: "Sure, the build is green." },
      { text: "The user asked about the build; it is green. Next: write the release notes." },
      { text: "Here are the notes." },
    ]);
    const { app, out } = await start(provider, [
      "how is the build?",
      "/compact the release notes",
      "/state",
      "go on",
    ]);
    const text = out();
    const oldId = /Compacted:.*New session (\S+);/.exec(text);
    expect(oldId).not.toBeNull();
    expect(text).toContain("Summarizing the session...");
    expect(text).toContain("a 14-word summary");
    expect(text).toContain("compacted from");
    expect(text).toContain("(The summary from /compact goes in with your next message.)");

    // The summary request replays the old history with the same system prompt and tools.
    const summaryRequest = provider.requests[1];
    expect(summaryRequest?.system).toBe(provider.requests[0]?.system);
    expect(summaryRequest?.history.at(-1)).toMatchObject({ type: "user" });
    const asked = summaryRequest?.history.at(-1);
    expect(asked?.type === "user" && asked.text).toContain("The next task is: the release notes");

    // The new session starts empty and gets the summary with the next message.
    const next = provider.requests[2];
    expect(next?.history).toHaveLength(1);
    const first = next?.history[0];
    expect(first?.type === "user" && first.text).toContain("which was compacted");
    expect(first?.type === "user" && first.text).toContain("Next: write the release notes.");
    expect(first?.type === "user" && first.text).toContain("Focus from now on: the release notes");
    expect(first?.type === "user" && first.text).toMatch(/go on$/);
    expect(app.session.items).toHaveLength(2);

    // Each session keeps its own log, and they point at each other.
    const sessions = join(app.workspace.root, ".harness/sessions");
    const newLog = (await readFile(join(app.sessionFolder, "session.jsonl"), "utf8")).split("\n");
    const meta = JSON.parse(newLog[0] ?? "{}");
    expect(meta.from).toBeTypeOf("string");
    const oldLog = await readFile(join(sessions, meta.from, "session.jsonl"), "utf8");
    expect(oldLog).toContain(`"type":"compacted_to","session":"${app.sessionId}"`);
    expect(app.sessionFolder).toBe(join(sessions, app.sessionId));
  });

  it("does nothing before the first message", async () => {
    const provider = new FakeProvider([]);
    const { out } = await start(provider, ["/compact"]);
    expect(out()).toContain("Nothing to compact yet.");
    expect(provider.requests).toHaveLength(0);
  });
});

describe("built-in skills and new skills mid-session", () => {
  const skillFile = (name: string, description: string) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\nDo it.\n`;

  it("ships built-in skills that your own skill of the same name replaces", async () => {
    await mkdir(join(base, "home/skills/study"), { recursive: true });
    await writeFile(join(base, "home/skills/study/SKILL.md"), skillFile("study", "My own study"));
    const { app, out } = await start(new FakeProvider([]), ["/skills"]);
    expect(out()).toContain("/skill-creator  Writes a new skill");
    expect(out()).toContain("(built-in)");
    expect(out()).toContain("/study  My own study (user)");
    expect(app.session.systemPrompt).toContain("- learn-from-session: ");
  });

  it("leaves them out when config.json says builtInSkills: false, or one by --no-skill", async () => {
    await writeFile(join(base, "home/config.json"), JSON.stringify({ builtInSkills: false }));
    const off = await start(new FakeProvider([]), []);
    expect(off.app.session.systemPrompt).not.toContain("skill-creator");
    await writeFile(join(base, "home/config.json"), "{}");
    const app = await createApp({
      provider: new FakeProvider([]),
      workspaceFolder: join(base, "ws"),
      effort: "low",
      readLine: async () => null,
      write: () => {},
      home: join(base, "home"),
      hiddenSkills: ["tune-up"],
    });
    expect(app.session.systemPrompt).toContain("- skill-eval: ");
    expect(app.session.systemPrompt).not.toContain("- tune-up: ");
  });

  it("announces a skill the agent writes, so it loads in the same turn", async () => {
    const path = join(base, "home/skills/haiku/SKILL.md");
    const provider = new FakeProvider([
      {
        calls: [
          {
            id: "w",
            name: "write_file",
            input: { path, content: skillFile("haiku", "Answers in a haiku.") },
          },
        ],
      },
      { calls: [{ id: "l", name: "load_skill", input: { name: "haiku" } }] },
      { text: "done" },
    ]);
    const { app } = await start(provider, ["make a haiku skill", "y"]);
    const results = app.session.items.filter((item) => item.type === "tool_results");
    const written = results[0]?.type === "tool_results" ? results[0].results[0] : undefined;
    expect(written?.output).toContain("- new: haiku: Answers in a haiku.");
    const loaded = results[1]?.type === "tool_results" ? results[1].results[0] : undefined;
    expect(loaded?.isError).toBe(false);
    expect(loaded?.output).toContain("Skill: haiku");
  });

  it("tells the agent about a skill you add by hand, with your next message", async () => {
    const provider = new FakeProvider([{ text: "one" }, { text: "two" }]);
    const lines = ["first", "/skills reload", "second"];
    let out = "";
    const readLine = async () => {
      const line = lines.shift() ?? null;
      if (line === "/skills reload") {
        await mkdir(join(base, "home/skills/limerick"), { recursive: true });
        await writeFile(
          join(base, "home/skills/limerick/SKILL.md"),
          skillFile("limerick", "Answers in a limerick."),
        );
      }
      return line;
    };
    const app = await createApp({
      provider,
      workspaceFolder: join(base, "ws"),
      effort: "low",
      readLine,
      write: (text) => {
        out += text;
      },
      home: join(base, "home"),
    });
    await runRepl(
      app.session,
      readLine,
      (text) => {
        out += text;
      },
      app.repl,
    );
    expect(out).toContain("- new: limerick: Answers in a limerick.");
    expect(out).toContain("The agent hears about this with your next message.");
    const sent = provider.requests[1]?.history.at(-1);
    expect(sent?.type === "user" && sent.text).toMatch(/- new: limerick: [^\n]*\n\]\n\nsecond$/);
  });

  it("refuses to write something shaped like a key into a skill or agent, before asking", async () => {
    const provider = new FakeProvider([
      {
        calls: [
          {
            id: "k",
            name: "write_file",
            input: {
              path: join(base, "home/agents/leaky.md"),
              content: "api_key = sk-abcdefghijklmnopqrstuvwxyz",
            },
          },
          {
            id: "n",
            name: "write_file",
            input: { path: "notes.txt", content: "api_key = sk-abcdefghijklmnopqrstuvwxyz" },
          },
        ],
      },
      { text: "ok" },
    ]);
    const { app } = await start(provider, ["save it", "y"]);
    const results = app.session.items.find((item) => item.type === "tool_results");
    const [agent, notes] = results?.type === "tool_results" ? results.results : [];
    expect(agent?.isError).toBe(true);
    expect(agent?.output).toContain("Skills and agents never store secrets");
    // One "y" was given: the refused write never asked, so the yes went to notes.txt.
    expect(notes?.isError).toBe(false);
  });
});
