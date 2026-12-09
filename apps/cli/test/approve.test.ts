import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider, Session } from "@harness/core";
import { createToolContext, createToolSet, readTools, Workspace, writeTools } from "@harness/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApprover, parseAnswer } from "../src/approve.ts";
import { runRepl } from "../src/repl.ts";

describe("parseAnswer", () => {
  it.each([
    ["y", "yes"],
    [" YES ", "yes"],
    ["n", "no"],
    ["a", "always"],
    ["maybe", null],
  ])("reads %j as %j", (line, answer) => {
    expect(parseAnswer(line)).toBe(answer);
  });
});

describe("approving a change in the chat", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "harness-cli-"));
    await writeFile(join(folder, "notes.md"), "draft\n");
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  async function chat(lines: string[]): Promise<{ out: string; prompts: string[] }> {
    const workspace = await Workspace.open(folder);
    const provider = new FakeProvider([
      {
        calls: [
          { id: "r", name: "read_file", input: { path: "notes.md", offset: null, limit: null } },
        ],
      },
      {
        calls: [
          {
            id: "e",
            name: "edit_file",
            input: {
              path: "notes.md",
              old_string: "draft",
              new_string: "final",
              replace_all: null,
            },
          },
        ],
      },
      { text: "Done." },
    ]);
    let out = "";
    const prompts: string[] = [];
    const write = (text: string) => {
      out += text;
    };
    const readLine = async (prompt = "> ") => {
      prompts.push(prompt);
      return lines.shift() ?? null;
    };
    const tools = createToolSet([...readTools(), ...writeTools()], createToolContext(workspace), {
      approve: createApprover(readLine, write),
    });
    const session = new Session({
      provider,
      systemPrompt: "t",
      tools: tools.specs,
      executeTools: tools.execute,
    });
    await runRepl(session, readLine, write);
    return { out, prompts };
  }

  it("changes the file only after the user types y", async () => {
    const { out, prompts } = await chat(["finish my notes", "huh", "y"]);
    expect(out).toContain("Change notes.md");
    expect(out).toContain("Please answer y, n or a.");
    expect(prompts.filter((prompt) => prompt.startsWith("Allow?"))).toHaveLength(2);
    expect(await readFile(join(folder, "notes.md"), "utf8")).toBe("final\n");
  });

  it("keeps the file when the user types n", async () => {
    await chat(["finish my notes", "n"]);
    expect(await readFile(join(folder, "notes.md"), "utf8")).toBe("draft\n");
  });
});
