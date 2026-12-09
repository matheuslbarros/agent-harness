import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createToolContext, createToolSet, type ToolSet, type Workspace } from "@harness/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/memory.ts";
import { memoryPrompt, memoryTools } from "../src/memory-tools.ts";
import { makeFolder } from "./helpers.ts";

let root: string;
let cleanup: () => Promise<void>;
let store: MemoryStore;
let tools: ToolSet;

beforeEach(async () => {
  ({ root, cleanup } = await makeFolder({}));
  store = new MemoryStore({
    user: join(root, "home/memory"),
    project: join(root, "ws/.harness/memory"),
  });
  tools = createToolSet(memoryTools(store), createToolContext({} as Workspace));
});
afterEach(() => cleanup());

async function call(name: string, input: Record<string, unknown>) {
  const [result] = await tools.execute([{ id: "1", name, input }], {} as never);
  if (result === undefined) throw new Error("no result");
  return result;
}

describe("memory tools", () => {
  it("saves a file with frontmatter and keeps each folder's MEMORY.md index", async () => {
    const saved = await call("memory_write", {
      path: "user/code-style.md",
      description: "How the user likes code written",
      content: "- Uses double quotes in TypeScript (said 2026-12-09)",
    });
    expect(saved.output).toBe("Saved user/code-style.md.");
    expect(await readFile(join(root, "home/memory/code-style.md"), "utf8")).toBe(
      "---\ndescription: How the user likes code written\n---\n\n- Uses double quotes in TypeScript (said 2026-12-09)\n",
    );
    expect(await readFile(join(root, "home/memory/MEMORY.md"), "utf8")).toBe(
      "# Memory index\n\n- [code-style.md](code-style.md): How the user likes code written\n",
    );
    expect(await store.index()).toBe("- user/code-style.md: How the user likes code written");
  });

  it("edits a line, searches, reads and deletes", async () => {
    await store.write(
      "project/stack.md",
      "This project's stack",
      "- Uses Jest (said 2026-12-01)\n- Node 22",
    );
    await call("memory_edit", {
      path: "project/stack.md",
      old_string: "Uses Jest",
      new_string: "Uses Vitest",
    });
    expect((await call("memory_search", { query: "vitest" })).output).toBe(
      "project/stack.md:5: - Uses Vitest (said 2026-12-01)",
    );
    expect((await call("memory_read", { path: "project/stack.md" })).output).toContain("Node 22");
    expect((await call("memory_delete", { path: "project/stack.md" })).output).toBe(
      "Deleted project/stack.md.",
    );
    expect(await store.list()).toEqual([]);
  });

  it.each([
    ["my api_key = abc123", /never stores secrets/],
    ["token sk-ant-api03-abcdefghijklmnopqrstuv", /never stores secrets/],
  ])("refuses to save %j", async (content, message) => {
    const result = await call("memory_write", { path: "user/x.md", description: "x", content });
    expect(result).toMatchObject({ isError: true });
    expect(result.output).toMatch(message);
    expect(await store.list()).toEqual([]);
  });

  it.each(["../escape.md", "user/../../x.md", "notes.md", "user/MEMORY.md", "user/Bad Name.md"])(
    "refuses the path %j",
    async (path) => {
      const result = await call("memory_write", { path, description: "x", content: "y" });
      expect(result.output).toMatch(/isn't a memory path/);
    },
  );

  it("tells listeners what changed", async () => {
    const changes: string[] = [];
    store.onChange((change) => changes.push(`${change.kind} ${change.path}`));
    await store.write("user/a.md", "A", "- a");
    await store.forget("user/a.md");
    expect(changes).toEqual(["saved user/a.md", "deleted user/a.md"]);
  });

  it("forgets single lines by text", async () => {
    await store.write("user/a.md", "A", "- likes tea\n- likes coffee");
    expect(await store.forget("user/a.md", "COFFEE")).toBe(1);
    expect((await store.parsed("user/a.md")).body).toBe("- likes tea");
  });
});

describe("memoryPrompt", () => {
  it("includes the index, the date and the rules", async () => {
    await store.write("user/a.md", "About the user", "- x");
    const prompt = memoryPrompt(await store.index(), "2026-12-09");
    expect(prompt).toContain("- user/a.md: About the user");
    expect(prompt).toContain("(said 2026-12-09)");
    expect(memoryPrompt("", "2026-12-09")).toContain("(empty: nothing saved yet)");
  });

  it("caps a long index", async () => {
    for (let i = 0; i < 60; i++) {
      await store.write(
        `user/topic-${String(i).padStart(2, "0")}.md`,
        "A fairly long description of a subject",
        "- x",
      );
    }
    const index = await store.index();
    expect(index.length).toBeLessThan(2_100);
    expect(index).toMatch(/use memory_search to find them\)$/);
  });
});
