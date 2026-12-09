import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lineDiff } from "../src/diff.ts";
import { readTools } from "../src/read-tools.ts";
import {
  type ApprovalAnswer,
  type ApprovalRequest,
  createToolSet,
  type ToolSet,
} from "../src/runner.ts";
import { createToolContext } from "../src/tool.ts";
import type { Workspace } from "../src/workspace.ts";
import { writeTools } from "../src/write-tools.ts";
import { makeWorkspace } from "./helpers.ts";

let workspace: Workspace;
let base: string;
let cleanup: () => Promise<void>;
let asked: ApprovalRequest[];
let answers: ApprovalAnswer[];
let tools: ToolSet;

beforeEach(async () => {
  ({ workspace, base, cleanup } = await makeWorkspace({
    "a.txt": "one\ntwo\nthree\n",
    "dup.txt": "x\nx\n",
  }));
  asked = [];
  answers = [];
  tools = createToolSet([...readTools(), ...writeTools()], createToolContext(workspace), {
    approve: async (request) => {
      asked.push(request);
      return answers.shift() ?? "no";
    },
  });
});
afterEach(() => cleanup());

async function call(name: string, input: Record<string, unknown>) {
  const [result] = await tools.execute([{ id: "1", name, input }], {} as never);
  if (result === undefined) throw new Error("no result");
  return result;
}

const read = (path: string) => call("read_file", { path, offset: null, limit: null });
const onDisk = (path: string) => readFile(join(workspace.root, path), "utf8");

describe("edit_file", () => {
  it("needs the file to be read first", async () => {
    const result = await call("edit_file", {
      path: "a.txt",
      old_string: "two",
      new_string: "2",
      replace_all: null,
    });
    expect(result).toMatchObject({
      isError: true,
      output: "Read a.txt with read_file before changing it.",
    });
    expect(asked).toHaveLength(0);
  });

  it("shows a diff, waits for yes, then edits", async () => {
    await read("a.txt");
    answers = ["yes"];
    const result = await call("edit_file", {
      path: "a.txt",
      old_string: "two",
      new_string: "2",
      replace_all: null,
    });
    expect(result).toMatchObject({ isError: false, output: "Edited a.txt." });
    expect(asked).toEqual([
      { tool: "edit_file", summary: "Change a.txt", preview: " one\n-two\n+2\n three" },
    ]);
    expect(await onDisk("a.txt")).toBe("one\n2\nthree\n");
  });

  it("leaves the file alone when the user says no", async () => {
    await read("a.txt");
    const result = await call("edit_file", {
      path: "a.txt",
      old_string: "two",
      new_string: "2",
      replace_all: null,
    });
    expect(result).toMatchObject({ isError: true, output: "The user declined this change." });
    expect(await onDisk("a.txt")).toBe("one\ntwo\nthree\n");
  });

  it("refuses a file that changed since it was read", async () => {
    await read("a.txt");
    await writeFile(join(workspace.root, "a.txt"), "someone else's edit, longer\n");
    const result = await call("edit_file", {
      path: "a.txt",
      old_string: "two",
      new_string: "2",
      replace_all: null,
    });
    expect(result.output).toMatch(/changed since you last read it/);
  });

  it("asks for a unique match or replace_all", async () => {
    await read("dup.txt");
    const once = await call("edit_file", {
      path: "dup.txt",
      old_string: "x",
      new_string: "y",
      replace_all: null,
    });
    expect(once.output).toMatch(/appears 2 times/);
    answers = ["yes"];
    await call("edit_file", {
      path: "dup.txt",
      old_string: "x",
      new_string: "$&y",
      replace_all: true,
    });
    expect(await onDisk("dup.txt")).toBe("$&y\n$&y\n");
  });

  it("reports text that isn't there before asking", async () => {
    await read("a.txt");
    const result = await call("edit_file", {
      path: "a.txt",
      old_string: "four",
      new_string: "4",
      replace_all: null,
    });
    expect(result.output).toMatch(/wasn't found/);
    expect(asked).toHaveLength(0);
  });
});

describe("write_file", () => {
  it("creates a new file and its folders without a prior read", async () => {
    answers = ["yes"];
    const result = await call("write_file", { path: "new/dir/b.txt", content: "hi\n" });
    expect(result.output).toBe("Created new/dir/b.txt (2 lines).");
    expect(asked[0]).toEqual({
      tool: "write_file",
      summary: "Create new/dir/b.txt",
      preview: "+hi",
    });
    expect(await onDisk("new/dir/b.txt")).toBe("hi\n");
  });

  it("needs a read before replacing an existing file", async () => {
    const result = await call("write_file", { path: "a.txt", content: "x" });
    expect(result.output).toBe("Read a.txt with read_file before changing it.");
  });

  it("can edit again after its own write without reading", async () => {
    answers = ["yes", "yes"];
    await call("write_file", { path: "c.txt", content: "v1\n" });
    const result = await call("edit_file", {
      path: "c.txt",
      old_string: "v1",
      new_string: "v2",
      replace_all: null,
    });
    expect(result.isError).toBe(false);
  });

  it.each([
    ["../escape.txt", /outside the workspace/],
    [".git/config", /inside \.git/],
  ])("refuses %s", async (path, message) => {
    const result = await call("write_file", { path, content: "x" });
    expect(result.output).toMatch(message);
  });

  it("refuses a write through a symlink that leads outside", async () => {
    await symlink(base, join(workspace.root, "out"));
    const result = await call("write_file", { path: "out/escape.txt", content: "x" });
    expect(result.output).toMatch(/outside the workspace/);
  });
});

describe("approval", () => {
  it("'always' approves that tool for the rest of the session", async () => {
    answers = ["always"];
    await call("write_file", { path: "d1.txt", content: "1" });
    await call("write_file", { path: "d2.txt", content: "2" });
    expect(asked).toHaveLength(1);
    expect(await onDisk("d2.txt")).toBe("2");
  });

  it("asks one question at a time when writes run in parallel", async () => {
    let open = 0;
    let most = 0;
    const parallel = createToolSet(writeTools(), createToolContext(workspace), {
      approve: async () => {
        open++;
        most = Math.max(most, open);
        await new Promise((resolve) => setTimeout(resolve, 5));
        open--;
        return "yes";
      },
    });
    await parallel.execute(
      [
        { id: "1", name: "write_file", input: { path: "p1.txt", content: "1" } },
        { id: "2", name: "write_file", input: { path: "p2.txt", content: "2" } },
      ],
      {} as never,
    );
    expect(most).toBe(1);
  });

  it("refuses writes when there is no way to ask", async () => {
    const silent = createToolSet(writeTools(), createToolContext(workspace));
    const [result] = await silent.execute(
      [{ id: "1", name: "write_file", input: { path: "z.txt", content: "z" } }],
      {} as never,
    );
    expect(result?.output).toBe(
      "write_file needs the user's approval, and there's no way to ask here.",
    );
  });
});

describe("lineDiff", () => {
  it("keeps two lines of context and marks gaps", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i"].join("\n");
    const after = ["A", "b", "c", "d", "e", "f", "g", "h", "I"].join("\n");
    expect(lineDiff(before, after)).toBe("-a\n+A\n b\n c\n@@\n g\n h\n-i\n+I");
  });
});
