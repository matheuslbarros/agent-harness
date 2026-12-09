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
