import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readTools } from "../src/read-tools.ts";
import { createToolSet, type ToolSet } from "../src/runner.ts";
import { createToolContext } from "../src/tool.ts";
import { makeWorkspace } from "./helpers.ts";

let tools: ToolSet;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  const made = await makeWorkspace({
    "README.md": "# Demo\nHello world\n",
    "src/main.ts": 'import { greet } from "./greet.ts";\nconsole.log(greet("Ana"));\n',
    "src/greet.ts": 'export function greet(name: string) {\n  return "Hello " + name;\n}\n',
    "src/deep/util.test.ts": "it('works', () => {});\n",
    "node_modules/pkg/index.ts": "export const hello = 1;\n",
    "image.png": Buffer.from([137, 80, 78, 71, 0, 0, 0, 13]),
    "long.txt": Array.from({ length: 2_500 }, (_, i) => `line ${i + 1}`).join("\n"),
    "empty.txt": "",
  });
  tools = createToolSet(readTools(), createToolContext(made.workspace));
  cleanup = made.cleanup;
});
afterAll(() => cleanup());

async function call(
  name: string,
  input: Record<string, unknown>,
): Promise<{ output: string; isError: boolean }> {
  const [result] = await tools.execute([{ id: "1", name, input }], {} as never);
  if (result === undefined) throw new Error("no result");
  return result;
}

describe("read_file", () => {
  it("returns numbered lines", async () => {
    const result = await call("read_file", { path: "src/greet.ts", offset: null, limit: null });
    expect(result).toMatchObject({
      output: '1\texport function greet(name: string) {\n2\t  return "Hello " + name;\n3\t}',
      isError: false,
    });
  });

  it("reads a window with offset and limit", async () => {
    const result = await call("read_file", { path: "long.txt", offset: 10, limit: 2 });
    expect(result.output).toBe(
      "10\tline 10\n11\tline 11\n[Showing lines 10-11 of 2500. Use offset 12 to read on.]",
    );
  });

  it("stops at 2000 lines by default and says how to go on", async () => {
    const result = await call("read_file", { path: "long.txt", offset: null, limit: null });
    expect(result.output.split("\n")).toHaveLength(2_001);
    expect(result.output).toMatch(/Use offset 2001 to read on\.\]$/);
  });

  it.each([
    [{ path: "image.png" }, /binary file/],
    [{ path: "src" }, /is a folder/],
    [{ path: "missing.ts" }, /No such file or folder/],
    [{ path: "../outside.txt" }, /outside the workspace/],
    [{ path: "long.txt", offset: 9_999 }, /past the end/],
  ])("refuses %o", async (input, message) => {
    const result = await call("read_file", { offset: null, limit: null, ...input });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(message);
  });

  it("says when a file is empty", async () => {
    const result = await call("read_file", { path: "empty.txt", offset: null, limit: null });
    expect(result.output).toBe("empty.txt is empty.");
  });
});

describe("ls", () => {
  it("lists the root with folders marked", async () => {
    const result = await call("ls", { path: null });
    expect(result.output.split("\n")).toEqual([
      "README.md",
      "empty.txt",
      "image.png",
      "long.txt",
      "node_modules/",
      "src/",
    ]);
  });

  it("lists a subfolder", async () => {
    expect((await call("ls", { path: "src" })).output).toBe("deep/\ngreet.ts\nmain.ts");
  });
});

describe("glob", () => {
  it("skips the harness's session logs unless asked to look inside them", async () => {
    const made = await makeWorkspace({
      ".harness/sessions/s1/session.jsonl": "{}\n",
      ".harness/skills/demo/SKILL.md": "x\n",
    });
    const own = createToolSet(readTools(), createToolContext(made.workspace));
    const glob = async (path: string) => {
      const [result] = await own.execute(
        [{ id: "1", name: "glob", input: { pattern: "**/*", path } }],
        {} as never,
      );
      return result?.output;
    };
    expect(await glob(".harness")).toBe(".harness/skills/demo/SKILL.md");
    expect(await glob(".harness/sessions")).toBe(".harness/sessions/s1/session.jsonl");
    await made.cleanup();
  });

  it("matches names in any folder when the pattern has no slash, skipping node_modules", async () => {
    const result = await call("glob", { pattern: "*.ts", path: null });
    expect(result.output.split("\n")).toEqual([
      "src/deep/util.test.ts",
      "src/greet.ts",
      "src/main.ts",
    ]);
  });

  it("matches full paths when the pattern has a slash", async () => {
    const result = await call("glob", { pattern: "deep/**/*.ts", path: "src" });
    expect(result.output).toBe("src/deep/util.test.ts");
  });

  it("says when nothing matches", async () => {
    expect((await call("glob", { pattern: "*.py", path: null })).output).toBe(
      "No files match *.py in ..",
    );
  });
});

describe("grep", () => {
  it("finds matching lines with path and line number", async () => {
    const result = await call("grep", {
      pattern: "hello",
      path: null,
      glob: null,
      ignore_case: true,
    });
    expect(result.output.split("\n")).toEqual([
      "README.md:2: Hello world",
      'src/greet.ts:2: return "Hello " + name;',
    ]);
  });

  it("filters files by glob and is case sensitive by default", async () => {
    const result = await call("grep", {
      pattern: "greet",
      path: "src",
      glob: "main.ts",
      ignore_case: null,
    });
    expect(result.output.split("\n")).toEqual([
      'src/main.ts:1: import { greet } from "./greet.ts";',
      'src/main.ts:2: console.log(greet("Ana"));',
    ]);
  });

  it("reports a bad regular expression as a tool error", async () => {
    const result = await call("grep", { pattern: "(", path: null, glob: null, ignore_case: null });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/isn't a valid regular expression/);
  });
});
